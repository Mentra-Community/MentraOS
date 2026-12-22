import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import {createRequire} from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const require = createRequire(import.meta.url)
const {
  appBuildGradle,
  ensureSdk,
  gradleProperties,
  intuneEnabled,
  projectBuildGradle,
} = require("../modules/entra-auth/plugin/withIntune.js")
const {android: pin} = require("../modules/entra-auth/intune-sdk.json")

const ROOT_BUILD = `buildscript {
  repositories {
    google()
  }
  dependencies {
    classpath('com.android.tools.build:gradle')
  }
}

allprojects {
  repositories {
    google()
  }
}
`

const APP_BUILD = `apply plugin: "com.android.application"
android {
  namespace 'com.mentra.mentra'
}
`

test("the SDK is built in only when the build asks for it", () => {
  assert.equal(intuneEnabled({}), false)
  assert.equal(intuneEnabled({MENTRA_INTUNE_SDK: "0"}), false)
  assert.equal(intuneEnabled({MENTRA_INTUNE_SDK: "1"}), true)
})

test("without the SDK, the native projects are left as they are", () => {
  assert.equal(projectBuildGradle(ROOT_BUILD, false), ROOT_BUILD)
  assert.equal(appBuildGradle(APP_BUILD, false), APP_BUILD)
  assert.deepEqual(gradleProperties([], false), [{type: "property", key: "mentraIntune", value: "false"}])
})

test("with the SDK, the build plugin, Javassist and the SDK's repository are added once", () => {
  const root = projectBuildGradle(ROOT_BUILD, true)
  assert.match(root, new RegExp(`classpath "${pin.javassist}"`))
  assert.match(root, /classpath files\(new File\(new File\(rootDir, "\.\.\/\.intune-sdk\/[\d.]+"\), "files\/GradlePlugin\/com\.microsoft\.intune\.mam\.build\.jar"\)\)/)
  assert.match(root, /includeGroup\("com\.microsoft\.intune\.mam"\)/)
  // The classpath goes inside buildscript's dependencies, before the existing ones.
  assert.ok(root.indexOf("javassist") < root.indexOf("com.android.tools.build:gradle"))
  assert.equal(projectBuildGradle(root, true), root)

  const app = appBuildGradle(APP_BUILD, true)
  assert.match(app, /apply plugin: 'com\.microsoft\.intune\.mam'/)
  assert.match(app, new RegExp(`implementation "com\\.microsoft\\.intune\\.mam:intune-mam-sdk:${pin.version}"`))
  assert.match(app, /verify = true/)
  assert.equal(appBuildGradle(app, true), app)

  const properties = gradleProperties([{type: "property", key: "mentraIntune", value: "false"}], true)
  assert.deepEqual(properties, [{type: "property", key: "mentraIntune", value: "true"}])
})

test("a prebuild in place without the SDK removes what one with it added", () => {
  assert.equal(projectBuildGradle(projectBuildGradle(ROOT_BUILD, true), false).trimEnd(), ROOT_BUILD.trimEnd())
  assert.equal(appBuildGradle(appBuildGradle(APP_BUILD, true), false).trimEnd(), APP_BUILD.trimEnd())
})

test("an android/build.gradle without buildscript dependencies is refused", () => {
  assert.throws(() => projectBuildGradle("allprojects {}\n", true), /no buildscript dependencies/)
})

test("the pinned SDK is the release Microsoft publishes, with a hash for each file", () => {
  assert.match(pin.source, /^https:\/\/raw\.githubusercontent\.com\/microsoftconnect\/ms-intune-app-sdk-android\//)
  assert.ok(pin.source.endsWith(`/${pin.version}`))
  for (const hash of Object.values(pin.files)) assert.match(hash, /^[0-9a-f]{64}$/)
})

test("the SDK is downloaded once, checked against its hashes, and laid out as a Maven repository", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "intune-sdk-"))
  const hash = crypto.createHash("sha256").update("an aar").digest("hex")
  const pinned = {version: "1.0", source: "https://example.test/1.0", files: {"Microsoft.Intune.MAM.SDK.aar": hash}}
  const download = (url, destination) => fs.writeFileSync(destination, "an aar")
  const directory = ensureSdk(project, download, pinned)
  const artifact = path.join(directory, "m2/com/microsoft/intune/mam/intune-mam-sdk/1.0/intune-mam-sdk-1.0.aar")
  assert.equal(fs.readFileSync(artifact, "utf8"), "an aar")
  assert.match(
    fs.readFileSync(artifact.replace(/\.aar$/, ".pom"), "utf8"),
    /<artifactId>intune-mam-sdk<\/artifactId>/,
  )
  let again = 0
  ensureSdk(project, () => again++, pinned)
  assert.equal(again, 0)
})

test("a download whose hash differs from the pin is refused and not kept", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "intune-sdk-"))
  const pinned = {version: "1.0", source: "https://example.test/1.0", files: {"Microsoft.Intune.MAM.SDK.aar": "0".repeat(64)}}
  assert.throws(
    () => ensureSdk(project, (url, destination) => fs.writeFileSync(destination, "tampered"), pinned),
    /has sha256 [0-9a-f]{64}, expected 0{64}/,
  )
  assert.equal(fs.existsSync(path.join(project, ".intune-sdk/1.0/files/Microsoft.Intune.MAM.SDK.aar")), false)
})

test("the module's own Gradle build depends on the pinned version the prebuild publishes", () => {
  const gradle = fs.readFileSync(new URL("../modules/entra-auth/android/build.gradle", import.meta.url), "utf8")
  assert.match(gradle, /def intuneSdk = new groovy\.json\.JsonSlurper\(\)\.parse\(file\("\.\.\/intune-sdk\.json"\)\)\.android\n/)
  assert.match(gradle, /intune-mam-sdk:\$\{intuneSdk\.version\}/)
})
