import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import {createRequire} from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const require = createRequire(import.meta.url)
const {appBuildGradle, ensureSdk, projectBuildGradle} = require("../modules/entra-auth/plugin/withIntune.js")
const {withRetries} = require("../modules/entra-auth/plugin/sdkCache.js")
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

test("the build plugin, Javassist and the SDK's repository are added once", () => {
  const root = projectBuildGradle(ROOT_BUILD)
  assert.match(root, new RegExp(`classpath "${pin.javassist}"`))
  assert.match(root, /classpath files\(new File\(new File\(rootDir, "\.\.\/\.intune-sdk\/[\d.]+"\), "files\/GradlePlugin\/com\.microsoft\.intune\.mam\.build\.jar"\)\)/)
  assert.match(root, /includeGroup\("com\.microsoft\.intune\.mam"\)/)
  // The classpath goes inside buildscript's dependencies, before the existing ones.
  assert.ok(root.indexOf("javassist") < root.indexOf("com.android.tools.build:gradle"))
  assert.equal(projectBuildGradle(root), root)

  const app = appBuildGradle(APP_BUILD)
  assert.match(app, /apply plugin: 'com\.microsoft\.intune\.mam'/)
  assert.match(app, new RegExp(`implementation "com\\.microsoft\\.intune\\.mam:intune-mam-sdk:${pin.version}"`))
  assert.match(app, /verify = true/)
  assert.equal(appBuildGradle(app), app)
})

test("an android/build.gradle without buildscript dependencies is refused", () => {
  assert.throws(() => projectBuildGradle("allprojects {}\n"), /no buildscript dependencies/)
})

test("the pinned SDK is the release Microsoft publishes, with a hash for each file", () => {
  assert.match(pin.source, /^https:\/\/raw\.githubusercontent\.com\/microsoftconnect\/ms-intune-app-sdk-android\//)
  assert.ok(pin.source.endsWith(`/${pin.version}`))
  for (const hash of Object.values(pin.files)) assert.match(hash, /^[0-9a-f]{64}$/)
})

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), "intune-sdk-"))
const AAR = "Microsoft.Intune.MAM.SDK.aar"
const pinned = (sha256) => ({version: "1.0", source: "https://example.test/1.0", files: {[AAR]: sha256}})

test("the SDK is downloaded once per computer, checked against its hashes, and laid out as a Maven repository", () => {
  const [project, cache] = [temporary(), temporary()]
  const sdk = pinned(crypto.createHash("sha256").update("an aar").digest("hex"))
  let downloads = 0
  const download = (url, destination) => {
    downloads++
    assert.equal(url, `https://example.test/1.0/${AAR}`)
    fs.writeFileSync(destination, "an aar")
  }
  const directory = ensureSdk(project, download, sdk, cache)
  const artifact = path.join(directory, "m2/com/microsoft/intune/mam/intune-mam-sdk/1.0/intune-mam-sdk-1.0.aar")
  assert.equal(fs.readFileSync(artifact, "utf8"), "an aar")
  assert.match(
    fs.readFileSync(artifact.replace(/\.aar$/, ".pom"), "utf8"),
    /<artifactId>intune-mam-sdk<\/artifactId>/,
  )
  ensureSdk(project, download, sdk, cache)
  ensureSdk(temporary(), download, sdk, cache)
  assert.equal(downloads, 1)

  // A cached file that isn't the pinned one is replaced, never used.
  fs.writeFileSync(path.join(cache, "android-1.0", AAR), "tampered")
  const other = ensureSdk(temporary(), download, sdk, cache)
  assert.equal(downloads, 2)
  assert.equal(fs.readFileSync(path.join(other, "files", AAR), "utf8"), "an aar")
})

test("a download whose hash differs from the pin is refused and not kept", () => {
  const [project, cache] = [temporary(), temporary()]
  assert.throws(
    () => ensureSdk(project, (url, destination) => fs.writeFileSync(destination, "tampered"), pinned("0".repeat(64)), cache),
    /has sha256 [0-9a-f]{64}, expected 0{64}/,
  )
  assert.deepEqual(fs.readdirSync(path.join(cache, "android-1.0")), [])
  assert.equal(fs.existsSync(path.join(project, ".intune-sdk/1.0/files", AAR)), false)
})

test("a download that fails is tried again, and the last failure is the one reported", () => {
  let runs = 0
  const flaky = (failures) => () => {
    if (++runs <= failures) throw new Error(`failure ${runs}`)
    return "downloaded"
  }
  assert.equal(withRetries(flaky(2), [0, 0]), "downloaded")
  runs = 0
  assert.throws(() => withRetries(flaky(3), [0, 0]), /failure 3/)
})

test("the module's own Gradle build depends on the pinned version the prebuild publishes", () => {
  const gradle = fs.readFileSync(new URL("../modules/entra-auth/android/build.gradle", import.meta.url), "utf8")
  assert.match(gradle, /def intuneSdk = new groovy\.json\.JsonSlurper\(\)\.parse\(file\("\.\.\/intune-sdk\.json"\)\)\.android\n/)
  assert.match(gradle, /intune-mam-sdk:\$\{intuneSdk\.version\}/)
})
