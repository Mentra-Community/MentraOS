const {execFileSync} = require("child_process")
const fs = require("fs")
const path = require("path")
const {
  withEntitlementsPlist,
  withInfoPlist,
  withPodfile,
  withPodfileProperties,
  withXcodeProject,
} = require("expo/config-plugins")
const {mergeContents, removeGeneratedContents} = require("@expo/config-plugins/build/utils/generateCode")

const pin = require("../intune-sdk.json").ios

/**
 * The iOS side of plugin/withIntune.js: Microsoft's two frameworks as a local pod, and the Info.plist, entitlement
 * and build settings its guide asks for. Off, a prebuild in place removes whatever an earlier one with it added.
 */

/** Mentra's multitenant Microsoft app (`src/services/deployment/officialManifest.ts`). A Private Cloud's own is set at run time. */
const CLIENT_ID = "384eabaa-1140-4c74-88da-a19c687b152e"

const POD = "IntuneMAMSwift"

/** Where the SDK is kept, beside the app's native projects (`mobile/.intune-sdk/ios-<version>`, not checked in). */
function sdkDirectory(projectRoot, pinned = pin) {
  return path.join(projectRoot, ".intune-sdk", `ios-${pinned.version}`)
}

function podspec(pinned = pin) {
  return `Pod::Spec.new do |s|
  s.name = '${POD}'
  s.version = '${pinned.version}'
  s.summary = 'Microsoft Intune App SDK for iOS'
  s.homepage = 'https://github.com/microsoftconnect/ms-intune-app-sdk-ios'
  s.license = { :type => 'Microsoft', :text => 'Microsoft License Terms Intune App SDK for iOS' }
  s.author = 'Microsoft'
  s.source = { :git => '${pinned.repository}', :commit => '${pinned.commit}' }
  s.platforms = { :ios => '${pinned.deploymentTarget}' }
  s.vendored_frameworks = ${pinned.frameworks.map((name) => `'${name}'`).join(", ")}
  s.frameworks = 'AudioToolbox', 'CoreServices', 'ImageIO', 'LocalAuthentication', 'MessageUI', 'MetricKit', 'QuartzCore', 'Security', 'SystemConfiguration', 'WebKit'
  s.libraries = 'c++', 'sqlite3'
end
`
}

/**
 * Fetch the pinned commit of Microsoft's repository, once, and keep only the frameworks the app links. Git checks
 * every file against the commit's hash. `fetch(directory, pin)` and the pin are replaceable for tests.
 */
function ensureIosSdk(projectRoot, fetch = gitFetch, pinned = pin) {
  const directory = sdkDirectory(projectRoot, pinned)
  const stamp = path.join(directory, ".commit")
  const complete =
    fs.existsSync(stamp) &&
    fs.readFileSync(stamp, "utf8") === pinned.commit &&
    pinned.frameworks.every((name) => fs.existsSync(path.join(directory, name)))
  if (!complete) {
    const partial = `${directory}.partial`
    fs.rmSync(partial, {recursive: true, force: true})
    fs.mkdirSync(partial, {recursive: true})
    fetch(partial, pinned)
    for (const name of pinned.frameworks) {
      if (!fs.existsSync(path.join(partial, name))) throw new Error(`Intune App SDK ${pinned.version} has no ${name}`)
    }
    fs.writeFileSync(path.join(partial, ".commit"), pinned.commit)
    fs.rmSync(directory, {recursive: true, force: true})
    fs.renameSync(partial, directory)
  }
  fs.writeFileSync(path.join(directory, `${POD}.podspec`), podspec(pinned))
  return directory
}

function gitFetch(directory, {repository, commit, frameworks}) {
  const git = (...args) =>
    execFileSync("git", ["-C", directory, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "inherit"]}).trim()
  git("init", "--quiet")
  // As Microsoft committed them, whatever this computer's line ending settings.
  git("config", "core.autocrlf", "false")
  git("sparse-checkout", "set", "--no-cone", ...frameworks.map((name) => `/${name}/`))
  git("remote", "add", "origin", repository)
  git("config", "remote.origin.promisor", "true")
  git("config", "remote.origin.partialclonefilter", "blob:none")
  git("fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", commit)
  git("checkout", "--quiet", "--detach", commit)
  const actual = git("rev-parse", "HEAD")
  if (actual !== commit) throw new Error(`Intune App SDK: the checkout is ${actual}, expected ${commit}`)
  fs.rmSync(path.join(directory, ".git"), {recursive: true, force: true})
}

const POD_TAG = "entra-auth-intune-pod"

/** The app target links the SDK's pod. `sdk` is its folder, relative to the Podfile's. */
function podfile(contents, enabled, sdk) {
  const source = removeGeneratedContents(contents, POD_TAG) ?? contents
  if (!enabled) return source
  const anchor = /^\s*use_expo_modules!/m
  if (!anchor.test(source)) {
    throw new Error("@mentra/entra-auth needs use_expo_modules! in the Podfile's app target")
  }
  return mergeContents({
    src: source,
    newSrc: `  pod '${POD}', :path => '${sdk}'`,
    tag: POD_TAG,
    anchor,
    offset: 1,
    comment: "#",
  }).contents
}

const PROPERTY = "mentraIntune"

/** Read by MentraEntraAuth.podspec, which builds in `ios/Intune` or its stub. */
function podfileProperties(properties, enabled) {
  const {[PROPERTY]: _previous, ...others} = properties
  return enabled ? {...others, [PROPERTY]: "true"} : others
}

const SUFFIX = "-intunemam"
/** The schemes Microsoft's guide asks for besides the app's own: managed browsers and mobile threat defense apps. */
const QUERIED_SCHEMES = [
  "http-intunemam",
  "https-intunemam",
  "microsoft-edge-http-intunemam",
  "microsoft-edge-https-intunemam",
  "smart-ns",
  "zips",
  "lacoonsecurity",
  "wandera",
  "lookoutwork-ase",
  "skycure",
  "betteractiveshield",
  "smsec",
  "mvisionmobile",
  "scmx",
  "intunemam-mtd",
]
const FACE_ID = "Your organization can ask for Face ID before you use the Mentra App."

function withoutIntuneSchemes(schemes = []) {
  return schemes.filter((scheme) => !scheme.endsWith(SUFFIX) && !QUERIED_SCHEMES.includes(scheme))
}

/**
 * Info.plist as Microsoft's guide (stage 3) and its IntuneMAMConfigurator write it: the SDK's settings, and a copy of
 * each scheme the app declares or queries that ends in `-intunemam`.
 */
function infoPlist(plist, enabled, bundleIdentifier) {
  const {IntuneMAMSettings: _settings, NSFaceIDUsageDescription: faceId, ...others} = plist
  const types = (plist.CFBundleURLTypes ?? []).map((type) => ({
    ...type,
    CFBundleURLSchemes: withoutIntuneSchemes(type.CFBundleURLSchemes),
  }))
  const queried = withoutIntuneSchemes(plist.LSApplicationQueriesSchemes)
  const result = {
    ...others,
    ...(faceId && faceId !== FACE_ID ? {NSFaceIDUsageDescription: faceId} : {}),
    ...(plist.CFBundleURLTypes ? {CFBundleURLTypes: types} : {}),
    ...(plist.LSApplicationQueriesSchemes ? {LSApplicationQueriesSchemes: queried} : {}),
  }
  if (!enabled) return result
  const managed = (schemes) => [...schemes, ...schemes.map((scheme) => `${scheme}${SUFFIX}`)]
  return {
    ...result,
    // The app PIN can be Face ID, when the company's policy allows it.
    NSFaceIDUsageDescription: result.NSFaceIDUsageDescription ?? FACE_ID,
    CFBundleURLTypes: types.map((type) => ({...type, CFBundleURLSchemes: managed(type.CFBundleURLSchemes)})),
    LSApplicationQueriesSchemes: [...managed(queried), ...QUERIED_SCHEMES],
    IntuneMAMSettings: {
      ADALClientId: CLIENT_ID,
      ADALRedirectUri: `msauth.${bundleIdentifier}://auth`,
      // Media arrives from the glasses while the phone is locked. The SDK's default, NSFileProtectionComplete, makes
      // files unreadable about 10 seconds after it locks.
      MaxFileProtectionLevel: "NSFileProtectionCompleteUntilFirstUserAuthentication",
      // iOS also launches the app in the background, for the glasses: it starts then, not after the SDK's screens.
      FinishLaunchingAtStartup: true,
      // Miniapps' own pages, which the app's WebViews serve.
      WebViewHandledURLSchemes: ["miniapp"],
    },
  }
}

const KEYCHAIN_GROUPS = "keychain-access-groups"
const INTUNE_GROUP = "$(AppIdentifierPrefix)com.microsoft.intune.mam"

/** The keychain group Intune's apps share. The app's own group stays first: it is where its credentials are. */
function entitlements(values, enabled) {
  const groups = (values[KEYCHAIN_GROUPS] ?? []).filter((group) => group !== INTUNE_GROUP)
  if (!enabled) return values[KEYCHAIN_GROUPS] ? {...values, [KEYCHAIN_GROUPS]: groups} : values
  if (groups.length === 0) throw new Error("@mentra/entra-auth: the app's own keychain group must come first")
  return {...values, [KEYCHAIN_GROUPS]: [...groups, INTUNE_GROUP]}
}

/** Microsoft's guide: "Strip Swift Symbols" off. */
function xcodeProject(project, enabled) {
  for (const {buildSettings} of Object.values(project.pbxXCBuildConfigurationSection())) {
    if (!buildSettings?.PRODUCT_BUNDLE_IDENTIFIER) continue
    if (enabled) buildSettings.STRIP_SWIFT_SYMBOLS = "NO"
    else delete buildSettings.STRIP_SWIFT_SYMBOLS
  }
  return project
}

function withIntuneIos(config, enabled, {fetch = gitFetch} = {}) {
  config = withPodfile(config, (config) => {
    const {projectRoot, platformProjectRoot} = config.modRequest
    if (enabled) ensureIosSdk(projectRoot, fetch)
    const sdk = path.relative(platformProjectRoot, sdkDirectory(projectRoot)).split(path.sep).join("/")
    config.modResults.contents = podfile(config.modResults.contents, enabled, sdk)
    return config
  })
  config = withPodfileProperties(config, (config) => {
    config.modResults = podfileProperties(config.modResults, enabled)
    return config
  })
  config = withInfoPlist(config, (config) => {
    config.modResults = infoPlist(config.modResults, enabled, config.ios?.bundleIdentifier)
    return config
  })
  config = withEntitlementsPlist(config, (config) => {
    config.modResults = entitlements(config.modResults, enabled)
    return config
  })
  return withXcodeProject(config, (config) => {
    config.modResults = xcodeProject(config.modResults, enabled)
    return config
  })
}

module.exports = {
  withIntuneIos,
  ensureIosSdk,
  podfile,
  podfileProperties,
  infoPlist,
  entitlements,
  xcodeProject,
  CLIENT_ID,
}
