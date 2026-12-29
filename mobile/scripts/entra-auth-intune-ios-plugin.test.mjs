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
  frameworksSha256,
  infoPlist,
  podfile,
  xcodeProject,
} = require("../modules/entra-auth/plugin/withIntuneIos.js")
const {ios: pin} = require("../modules/entra-auth/intune-sdk.json")

const mobile = fileURLToPath(new URL("..", import.meta.url))
const PODFILE = "platform :ios, '18.0'\ntarget 'Mentra' do\n  use_expo_modules!\nend\n"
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

test("its pod joins the app target once", () => {
  const added = podfile(PODFILE, "../.intune-sdk/ios-1.0")
  assert.match(
    added,
    /use_expo_modules!\n# @generated begin entra-auth-intune-pod[^\n]*\n {2}pod 'IntuneMAMSwift', :path => '\.\.\/\.intune-sdk\/ios-1\.0'/,
  )
  assert.equal(podfile(added, "../.intune-sdk/ios-1.0"), added)
  assert.throws(() => podfile("target 'Mentra' do\nend\n", "sdk"), /use_expo_modules!/)
})

test("Info.plist has the SDK's settings and an -intunemam copy of each scheme", () => {
  const plist = infoPlist(PLIST, "com.mentra.mentra")
  assert.deepEqual(plist.CFBundleURLTypes, [
    {CFBundleURLSchemes: ["com.mentra", "com.mentra-intunemam"]},
    {CFBundleURLSchemes: ["msauth.com.mentra.mentra", "msauth.com.mentra.mentra-intunemam"]},
  ])
  for (const scheme of ["msauthv2", "msauthv2-intunemam", "msauthv3-intunemam", "https-intunemam", "ms-outlook-intunemam"]) {
    assert.equal(plist.LSApplicationQueriesSchemes.filter((item) => item === scheme).length, 1, scheme)
  }
  assert.equal(plist.IntuneMAMSettings.ADALClientId, CLIENT_ID)
  assert.equal(plist.IntuneMAMSettings.ADALRedirectUri, "msauth.com.mentra.mentra://auth")
  // Glasses media written while the phone is locked.
  assert.equal(plist.IntuneMAMSettings.MaxFileProtectionLevel, "NSFileProtectionCompleteUntilFirstUserAuthentication")
  // Ordinary people's use of the app isn't reported to Microsoft.
  assert.equal(plist.IntuneMAMSettings.MAMTelemetryDisabled, true)
  // The App Store refuses apps that require a policy to start.
  assert.equal("MAMPolicyRequired" in plist.IntuneMAMSettings, false)
  assert.ok(plist.NSFaceIDUsageDescription)
  assert.equal(infoPlist({...PLIST, NSFaceIDUsageDescription: "the app's own"}, "a").NSFaceIDUsageDescription, "the app's own")
  assert.deepEqual(infoPlist(plist, "com.mentra.mentra"), plist)
})

test("Intune's keychain group comes after the app's own", () => {
  const managed = entitlements(ENTITLEMENTS)
  assert.deepEqual(managed["keychain-access-groups"], [
    ...ENTITLEMENTS["keychain-access-groups"],
    "$(AppIdentifierPrefix)com.microsoft.intune.mam",
  ])
  assert.deepEqual(entitlements(managed), managed)
  assert.throws(() => entitlements({}), /own keychain group/)
})

test("the app keeps its Swift symbols", () => {
  const settings = {PRODUCT_BUNDLE_IDENTIFIER: "com.mentra.mentra"}
  xcodeProject(project(settings))
  assert.equal(settings.STRIP_SWIFT_SYMBOLS, "NO")
})

test("the SDK asks for its tokens with the app the built-in manifest names", () => {
  const manifest = fs.readFileSync(path.join(mobile, "src/services/deployment/officialManifest.ts"), "utf8")
  assert.match(manifest, new RegExp(`MENTRA_MICROSOFT_APP_CLIENT_ID = "${CLIENT_ID}"`))
})

test("the SDK is fetched once per computer, whole, checked against its hash, and laid out as a pod", () => {
  const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), "intune-ios-sdk-"))
  const [projectRoot, cache] = [temporary(), temporary()]
  let fetched = 0
  const fetch = (directory, {frameworks}) => {
    fetched++
    for (const name of frameworks) {
      fs.mkdirSync(path.join(directory, name))
      fs.writeFileSync(path.join(directory, name, "Info.plist"), name)
    }
  }
  const example = temporary()
  fetch(example, pin)
  const pinned = {...pin, version: "1.0", sha256: frameworksSha256(example, pin.frameworks)}
  fetched = 0

  const directory = ensureIosSdk(projectRoot, fetch, pinned, cache)
  const spec = fs.readFileSync(path.join(directory, "IntuneMAMSwift.podspec"), "utf8")
  assert.match(spec, /s\.vendored_frameworks = 'IntuneMAMSwift\.xcframework', 'IntuneMAMSwiftStub\.xcframework'/)
  ensureIosSdk(projectRoot, fetch, pinned, cache)
  ensureIosSdk(temporary(), fetch, pinned, cache)
  assert.equal(fetched, 1)

  // A cached copy that isn't the pinned one is replaced, never used.
  fs.writeFileSync(path.join(cache, "ios-1.0", pin.frameworks[0], "Info.plist"), "tampered")
  const other = ensureIosSdk(temporary(), fetch, pinned, cache)
  assert.equal(fetched, 2)
  assert.equal(frameworksSha256(other, pin.frameworks), pinned.sha256)

  // One that lacks a framework, or has another content, is refused and not kept.
  const [empty, changed] = [temporary(), temporary()]
  assert.throws(() => ensureIosSdk(temporary(), () => {}, pinned, empty), /expected [0-9a-f]{64}/)
  assert.throws(() => ensureIosSdk(temporary(), fetch, {...pinned, sha256: "0".repeat(64)}, changed), /expected 0{64}/)
  assert.deepEqual([...fs.readdirSync(empty), ...fs.readdirSync(changed)], [])
})

test("the pinned SDK is Microsoft's repository at a full commit, with a hash of its frameworks", () => {
  assert.equal(pin.repository, "https://github.com/microsoftconnect/ms-intune-app-sdk-ios.git")
  assert.match(pin.commit, /^[0-9a-f]{40}$/)
  assert.match(pin.sha256, /^[0-9a-f]{64}$/)
})

test("the app needs the iOS version the SDK does", () => {
  const script =
    'const c = require("./app.config.ts")({config: {}}); console.log(c.plugins.find((p) => p[0] === "expo-build-properties")[1].ios.deploymentTarget)'
  const target = execFileSync(process.execPath, ["--require", "tsx/cjs", "--eval", script], {
    cwd: mobile,
    encoding: "utf8",
    env: {
      ...process.env,
      EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN: "ci-dummy-not-a-real-token",
      MENTRAOS_PINNED_BUILD_NUMBER: "303000123",
    },
  }).trim()
  assert.equal(target, "18.0")
  assert.equal(target, pin.deploymentTarget)
})
