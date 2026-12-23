const {execFileSync} = require("child_process")
const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const {
  withEntitlementsPlist,
  withInfoPlist,
  withPodfile,
  withXcodeProject,
} = require("expo/config-plugins")
const {mergeContents, removeGeneratedContents} = require("@expo/config-plugins/build/utils/generateCode")

const pin = require("../intune-sdk.json").ios
const {sharedCache, withRetries} = require("./sdkCache")

/**
 * The iOS side of plugin/withIntune.js: Microsoft's two frameworks as a local pod, and the Info.plist, entitlement
 * and build settings its guide asks for.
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

/** One hash for the frameworks in `directory`: every file's path and content. */
function frameworksSha256(directory, frameworks) {
  const hash = crypto.createHash("sha256")
  const visit = (relative) => {
    const file = path.join(directory, relative)
    const stat = fs.lstatSync(file)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) visit(`${relative}/${name}`)
      return
    }
    if (!stat.isFile()) throw new Error(`Intune App SDK: ${relative} isn't a file`)
    const content = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
    hash.update(`${relative}\0${content}\n`)
  }
  for (const name of [...frameworks].sort()) visit(name)
  return hash.digest("hex")
}

/**
 * The frameworks the app links, at the pinned commit and refused if their hash differs from the pin: from the project,
 * else from this computer's cache, else from Microsoft's repository. `fetch(directory, pin)`, the pin and the cache are
 * replaceable for tests.
 */
function ensureIosSdk(projectRoot, fetch = gitFetch, pinned = pin, cache = sharedCache()) {
  const {frameworks, version, sha256: expected} = pinned
  const sha256 = (folder) =>
    frameworks.every((name) => fs.existsSync(path.join(folder, name))) ? frameworksSha256(folder, frameworks) : null
  // Builds on one Mac share the cache: each fills a folder of its own, and a rename puts it in place whole, unless
  // another build has just done so.
  const fill = (folder, put) => {
    const partial = `${folder}.${process.pid}.partial`
    fs.rmSync(partial, {recursive: true, force: true})
    fs.mkdirSync(partial, {recursive: true})
    try {
      put(partial)
      const actual = sha256(partial)
      if (actual !== expected) {
        throw new Error(`Intune App SDK ${version} for iOS: the frameworks have sha256 ${actual}, expected ${expected}`)
      }
      if (sha256(folder) === expected) return
      fs.rmSync(folder, {recursive: true, force: true})
      try {
        fs.renameSync(partial, folder)
      } catch (error) {
        if (sha256(folder) !== expected) throw error
      }
    } finally {
      fs.rmSync(partial, {recursive: true, force: true})
    }
  }
  const directory = sdkDirectory(projectRoot, pinned)
  if (sha256(directory) !== expected) {
    const cached = path.join(cache, `ios-${version}`)
    if (sha256(cached) !== expected) fill(cached, (partial) => fetch(partial, pinned))
    fill(directory, (partial) => {
      for (const name of frameworks) fs.cpSync(path.join(cached, name), path.join(partial, name), {recursive: true})
    })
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
  withRetries(() => git("fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", commit))
  // Downloads the files, which the fetch left out.
  withRetries(() => git("checkout", "--quiet", "--detach", commit))
  fs.rmSync(path.join(directory, ".git"), {recursive: true, force: true})
}

const POD_TAG = "entra-auth-intune-pod"

/** The app target links the SDK's pod. `sdk` is its folder, relative to the Podfile's. */
function podfile(contents, sdk) {
  const source = removeGeneratedContents(contents, POD_TAG) ?? contents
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

const SUFFIX = "-intunemam"
/**
 * The schemes Microsoft's guide asks for besides the app's own: managed browsers, mobile threat defense apps, and
 * Outlook for the `mailto:` links miniapps open.
 */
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
  "ms-outlook-intunemam",
]
const FACE_ID = "Your organization can ask for Face ID before you use the Mentra App."

function withoutIntuneSchemes(schemes = []) {
  return schemes.filter((scheme) => !scheme.endsWith(SUFFIX) && !QUERIED_SCHEMES.includes(scheme))
}

/**
 * Info.plist as Microsoft's guide (stage 3) and its IntuneMAMConfigurator write it: the SDK's settings, and a copy of
 * each scheme the app declares or queries that ends in `-intunemam`.
 */
function infoPlist(plist, bundleIdentifier) {
  // Without what an earlier prebuild in place added.
  const managed = (schemes) => {
    const own = withoutIntuneSchemes(schemes)
    return [...own, ...own.map((scheme) => `${scheme}${SUFFIX}`)]
  }
  return {
    ...plist,
    // The app PIN can be Face ID, when the company's policy allows it.
    NSFaceIDUsageDescription: plist.NSFaceIDUsageDescription ?? FACE_ID,
    CFBundleURLTypes: (plist.CFBundleURLTypes ?? []).map((type) => ({
      ...type,
      CFBundleURLSchemes: managed(type.CFBundleURLSchemes),
    })),
    LSApplicationQueriesSchemes: [...managed(plist.LSApplicationQueriesSchemes), ...QUERIED_SCHEMES],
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
      // By default the SDK reports every start of the app to Microsoft, whoever uses it.
      MAMTelemetryDisabled: true,
    },
  }
}

const KEYCHAIN_GROUPS = "keychain-access-groups"
const INTUNE_GROUP = "$(AppIdentifierPrefix)com.microsoft.intune.mam"

/** The keychain group Intune's apps share. The app's own group stays first: it is where its credentials are. */
function entitlements(values) {
  const groups = (values[KEYCHAIN_GROUPS] ?? []).filter((group) => group !== INTUNE_GROUP)
  if (groups.length === 0) throw new Error("@mentra/entra-auth: the app's own keychain group must come first")
  return {...values, [KEYCHAIN_GROUPS]: [...groups, INTUNE_GROUP]}
}

/** Microsoft's guide: "Strip Swift Symbols" off. */
function xcodeProject(project) {
  for (const {buildSettings} of Object.values(project.pbxXCBuildConfigurationSection())) {
    if (buildSettings?.PRODUCT_BUNDLE_IDENTIFIER) buildSettings.STRIP_SWIFT_SYMBOLS = "NO"
  }
  return project
}

function withIntuneIos(config, {fetch = gitFetch} = {}) {
  config = withPodfile(config, (config) => {
    const {projectRoot, platformProjectRoot} = config.modRequest
    const sdk = path.relative(platformProjectRoot, ensureIosSdk(projectRoot, fetch)).split(path.sep).join("/")
    config.modResults.contents = podfile(config.modResults.contents, sdk)
    return config
  })
  config = withInfoPlist(config, (config) => {
    config.modResults = infoPlist(config.modResults, config.ios?.bundleIdentifier)
    return config
  })
  config = withEntitlementsPlist(config, (config) => {
    config.modResults = entitlements(config.modResults)
    return config
  })
  return withXcodeProject(config, (config) => {
    config.modResults = xcodeProject(config.modResults)
    return config
  })
}

module.exports = {withIntuneIos, ensureIosSdk, frameworksSha256, podfile, infoPlist, entitlements, xcodeProject, CLIENT_ID}
