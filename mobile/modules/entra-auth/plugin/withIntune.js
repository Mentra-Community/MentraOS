const crypto = require("crypto")
const {execFileSync} = require("child_process")
const fs = require("fs")
const path = require("path")
const {withAppBuildGradle, withProjectBuildGradle} = require("expo/config-plugins")
const {createGeneratedHeaderComment, removeGeneratedContents} = require("@expo/config-plugins/build/utils/generateCode")

const pin = require("../intune-sdk.json").android
const {sharedCache, withRetries} = require("./sdkCache")
const {withIntuneIos} = require("./withIntuneIos")

/** Microsoft's Intune App SDK (app protection), in every build of the app. */

const AAR = "Microsoft.Intune.MAM.SDK.aar"
const PLUGIN_JAR = "GradlePlugin/com.microsoft.intune.mam.build.jar"
// The SDK as a one-artifact Maven repository, so the module and the app depend on it by coordinates. A library
// can't take a local .aar file.
const MAVEN_GROUP = "com.microsoft.intune.mam"
const MAVEN_ARTIFACT = "intune-mam-sdk"

/** Where the SDK is kept, beside the app's native projects (`mobile/.intune-sdk/<version>`, not checked in). */
function sdkDirectory(projectRoot, pinned = pin) {
  return path.join(projectRoot, ".intune-sdk", pinned.version)
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

/**
 * The pinned SDK files, refusing any whose hash differs from the pin: from the project, else from this computer's
 * cache, else from Microsoft's GitHub release. `download(url, destination)`, the pin and the cache are replaceable for
 * tests.
 */
function ensureSdk(projectRoot, download = curl, pinned = pin, cache = sharedCache()) {
  const directory = sdkDirectory(projectRoot, pinned)
  for (const [name, expected] of Object.entries(pinned.files)) {
    const matches = (file) => fs.existsSync(file) && sha256(file) === expected
    const destination = path.join(directory, "files", name)
    if (matches(destination)) continue
    const cached = path.join(cache, `android-${pinned.version}`, name)
    if (!matches(cached)) {
      fs.mkdirSync(path.dirname(cached), {recursive: true})
      // Builds on one Mac share the cache: each downloads beside it, and a rename puts a checked file in place.
      const partial = `${cached}.${process.pid}.partial`
      try {
        download(`${pinned.source}/${name}`, partial)
        const actual = sha256(partial)
        if (actual !== expected) {
          throw new Error(`Intune App SDK ${pinned.version}: ${name} has sha256 ${actual}, expected ${expected}`)
        }
        fs.renameSync(partial, cached)
      } finally {
        fs.rmSync(partial, {force: true})
      }
    }
    fs.mkdirSync(path.dirname(destination), {recursive: true})
    fs.copyFileSync(cached, destination)
  }
  const mavenDirectory = path.join(directory, "m2", ...MAVEN_GROUP.split("."), MAVEN_ARTIFACT, pinned.version)
  fs.mkdirSync(mavenDirectory, {recursive: true})
  fs.copyFileSync(
    path.join(directory, "files", AAR),
    path.join(mavenDirectory, `${MAVEN_ARTIFACT}-${pinned.version}.aar`),
  )
  fs.writeFileSync(
    path.join(mavenDirectory, `${MAVEN_ARTIFACT}-${pinned.version}.pom`),
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${MAVEN_GROUP}</groupId>
  <artifactId>${MAVEN_ARTIFACT}</artifactId>
  <version>${pinned.version}</version>
  <packaging>aar</packaging>
</project>
`,
  )
  return directory
}

function curl(url, destination) {
  const args = ["--fail", "--silent", "--show-error", "--location", "--connect-timeout", "20", "--max-time", "120"]
  withRetries(() => execFileSync("curl", [...args, "-o", destination, url], {stdio: ["ignore", "ignore", "inherit"]}))
}

/** Gradle's path to the SDK, from the generated `android` folder. */
function gradleSdkPath() {
  return `new File(rootDir, "../.intune-sdk/${pin.version}")`
}

const CLASSPATH_TAG = "entra-auth-intune-classpath"
const REPOSITORY_TAG = "entra-auth-intune-repository"
const APP_TAG = "entra-auth-intune-plugin"

function withoutTags(contents, tags) {
  return tags.reduce((source, tag) => removeGeneratedContents(source, tag) ?? source, contents)
}

/** The root build: the build plugin and Javassist on the buildscript classpath, and the SDK's Maven repository. */
function projectBuildGradle(contents) {
  const source = withoutTags(contents, [CLASSPATH_TAG, REPOSITORY_TAG])
  const anchor = /buildscript\s*\{[\s\S]*?dependencies\s*\{[^\n]*\n/.exec(source)
  if (!anchor) throw new Error("@mentra/entra-auth: no buildscript dependencies in android/build.gradle")
  const classpath = `    classpath "${pin.javassist}"
    classpath files(new File(${gradleSdkPath()}, "files/${PLUGIN_JAR}"))`
  const at = anchor.index + anchor[0].length
  const withClasspath = [
    source.slice(0, at),
    createGeneratedHeaderComment(classpath, CLASSPATH_TAG, "//"),
    "\n",
    classpath,
    `\n// @generated end ${CLASSPATH_TAG}\n`,
    source.slice(at),
  ].join("")
  const repository = `allprojects {
  repositories {
    maven {
      url = uri(new File(${gradleSdkPath()}, "m2"))
      content { includeGroup("${MAVEN_GROUP}") }
    }
  }
}`
  return [
    withClasspath.trimEnd(),
    createGeneratedHeaderComment(repository, REPOSITORY_TAG, "//"),
    repository,
    `// @generated end ${REPOSITORY_TAG}`,
    "",
  ].join("\n")
}

/**
 * The app module applies the build plugin, which rewrites the app's and every library's classes onto the SDK's
 * (Activity to MAMActivity and so on). `report` writes what it changed to build/outputs/logs; `verify` checks it.
 */
function appBuildGradle(contents) {
  const source = withoutTags(contents, [APP_TAG])
  const block = `apply plugin: 'com.microsoft.intune.mam'
dependencies {
    implementation "${MAVEN_GROUP}:${MAVEN_ARTIFACT}:${pin.version}"
}
intunemam {
    report = true
    verify = true
}`
  return [
    source.trimEnd(),
    createGeneratedHeaderComment(block, APP_TAG, "//"),
    block,
    `// @generated end ${APP_TAG}`,
    "",
  ].join("\n")
}

function withIntune(config, {download = curl} = {}) {
  config = withIntuneIos(config)
  config = withProjectBuildGradle(config, (config) => {
    if (config.modResults.language !== "groovy") {
      throw new Error("@mentra/entra-auth requires a Groovy android/build.gradle")
    }
    ensureSdk(config.modRequest.projectRoot, download)
    config.modResults.contents = projectBuildGradle(config.modResults.contents)
    return config
  })
  return withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== "groovy") {
      throw new Error("@mentra/entra-auth requires a Groovy app/build.gradle")
    }
    config.modResults.contents = appBuildGradle(config.modResults.contents)
    return config
  })
}

module.exports = {withIntune, ensureSdk, projectBuildGradle, appBuildGradle}
