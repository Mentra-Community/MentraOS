const path = require("path")
const {withAppBuildGradle, withPodfile} = require("expo/config-plugins")
const {
  createGeneratedHeaderComment,
  mergeContents,
  removeGeneratedContents,
} = require("@expo/config-plugins/build/utils/generateCode")

// Calling and Common come as Microsoft's prebuilt dynamic XCFrameworks, from
// this module's own podspecs: Calling's umbrella header and LC_LOAD_DYLIB both
// require Common.framework, and the Calling releases that build with Xcode 27
// are not on CocoaPods trunk. Every host that links this module gets both. The
// podspecs are found from the Podfile's own folder: a host that has this module
// only through @mentra/engine can't resolve it by name under an isolated install.
function acsPods(podfileDirectory) {
  const moduleIos = path.relative(podfileDirectory, path.join(__dirname, "ios")).split(path.sep).join("/")
  return `  acs_meeting_ios = File.expand_path('${moduleIos}', __dir__)
  pod 'AzureCommunicationCommon', :podspec => File.join(acs_meeting_ios, 'AzureCommunicationCommon.podspec')
  pod 'AzureCommunicationCalling', :podspec => File.join(acs_meeting_ios, 'AzureCommunicationCalling.podspec')`
}

module.exports = function withAcsMeeting(config) {
  config = withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== "groovy") {
      throw new Error("@mentra/acs-meeting requires a Groovy app/build.gradle")
    }
    // A library cannot enable desugaring for its consuming app. Keep this
    // requirement with ACS, including hosts that do not use the Crust plugin.
    const tag = "acs-core-library-desugaring"
    const contents = removeGeneratedContents(config.modResults.contents, tag) ?? config.modResults.contents
    const desugaring = `android {
    compileOptions {
        coreLibraryDesugaringEnabled true
    }
}
dependencies {
    coreLibraryDesugaring 'com.android.tools:desugar_jdk_libs:2.1.4'
}`
    config.modResults.contents = [
      contents.trimEnd(),
      createGeneratedHeaderComment(desugaring, tag, "//"),
      desugaring,
      `// @generated end ${tag}`,
      "",
    ].join("\n")
    return config
  })
  return withPodfile(config, (config) => {
    // Podfiles generated before the vendored pods carry the old hook that
    // built Common from source. Drop it so a prebuild in place replaces it.
    const contents =
      removeGeneratedContents(config.modResults.contents, "acs-common-framework") ?? config.modResults.contents
    const anchor = /^\s*use_expo_modules!/m
    if (!anchor.test(contents)) {
      throw new Error("@mentra/acs-meeting needs use_expo_modules! in the Podfile's app target")
    }
    config.modResults.contents = mergeContents({
      src: contents,
      newSrc: acsPods(config.modRequest.platformProjectRoot),
      tag: "acs-vendored-pods",
      anchor,
      offset: 1,
      comment: "#",
    }).contents
    return config
  })
}
