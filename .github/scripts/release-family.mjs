import {existsSync, readFileSync} from "node:fs"
import {createHash} from "node:crypto"
import path from "node:path"

import {validatePrivateDeploymentRecord} from "./coordinated-private-deployment-records.mjs"
import {validateCloudV2DeploymentRecord} from "./coordinated-cloud-v2-records.mjs"
import {validateRuntimeImageRecord} from "./coordinated-runtime-image-records.mjs"
import {validateMentraosTestflightDistribution} from "./mentraos-testflight-distribution.mjs"

const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const CHANNELS = new Set(["dev", "beta", "production"])
const KINDS = new Set(["package", "product"])
const PUBLISH_TARGETS = new Set(["app-store-connect", "google-play", "maven-central", "npm", "swift-package-manager"])
const PUBLICATION_STATUSES = new Set(["promoted", "published", "reused", "submitted"])
// A release is published once its downloads are on the CDN: Google Play's
// outcome is recorded beside them, and may be held (PLAY_HOLD_REVIEW) or
// failed (release-android.yml).
const GOOGLE_PLAY_STATUSES = new Set([...PUBLICATION_STATUSES, "held", "failed"])
const SHA256_PATTERN = /^[0-9a-f]{64}$/

function fail(message) {
  throw new Error(`Invalid release family: ${message}`)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`Could not read JSON from ${file}: ${error.message}`)
  }
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) fail(`${label} must be a non-empty string`)
  return value
}

function requireUniqueStrings(values, label) {
  if (!Array.isArray(values)) fail(`${label} must be an array`)
  const seen = new Set()
  for (const value of values) {
    requireString(value, `${label} entry`)
    if (seen.has(value)) fail(`${label} contains duplicate ${value}`)
    seen.add(value)
  }
  return seen
}

function changelogForVersion(rootDir, version) {
  const relativePath = `changelogs/${version}.md`
  const file = path.join(rootDir, relativePath)
  if (!existsSync(file)) fail(`missing ${relativePath} for the current family base version`)
  const content = readFileSync(file)
  if (content.length === 0) fail(`${relativePath} must not be empty`)
  return {
    version,
    path: relativePath,
    sha256: createHash("sha256").update(content).digest("hex"),
  }
}

function validateChangelog(changelog, familyBaseVersion) {
  if (
    changelog?.version !== familyBaseVersion ||
    changelog?.path !== `changelogs/${familyBaseVersion}.md` ||
    !SHA256_PATTERN.test(changelog?.sha256 || "")
  ) {
    throw new Error("Release plan has invalid changelog provenance")
  }
  return changelog
}

export function validateFamilyBaseVersion(version) {
  if (typeof version !== "string" || !STABLE_VERSION_PATTERN.test(version)) {
    fail(`family base version ${JSON.stringify(version)} must be a plain X.Y.Z version`)
  }
  return version
}

// Every store build number in the family (the Mentra App's iOS build and
// Android versionCode, and the ASG client's versionCode) derives from the family
// base version, so a number says which release it belongs to and every channel
// of a family orders naturally: MAJOR*100_000_000 + MINOR*1_000_000 +
// PATCH*10_000 + SEQUENCE. Dev and beta use the coordinated run number as the
// sequence; production takes the next free sequence above everything the
// stores already hold for the family. MINOR and PATCH are limited to 99 so the
// windows never overlap, and MAJOR to 20 so codes stay under Android's
// 2,100,000,000 limit. Two legacy namespaces sit below every family window:
// the timestamp scheme of the pre-coordinated releases (below 60 million) and
// the first coordinated allocator's 100_000_000 + run number. The Mentra App's
// 3.1.0 betas and early 3.2.0 dev builds used a flat 310_000_000 + run number
// and sit above their families' windows; testers on those Android builds
// reinstall once to rejoin the release train.
export const BUILD_NUMBER_MAJOR_WEIGHT = 100_000_000
export const BUILD_NUMBER_MINOR_WEIGHT = 1_000_000
export const BUILD_NUMBER_PATCH_WEIGHT = 10_000
export const BUILD_NUMBER_MAX_SEQUENCE = BUILD_NUMBER_PATCH_WEIGHT - 1
// Release channels (dev, beta, production) allocate sequences from this band;
// the sequences above it are reserved for local and pull-request builds, which
// must always outrank every release of their family.
export const BUILD_NUMBER_RELEASE_SEQUENCE_LIMIT = 2_999

export function familyBuildNumberPrefix(baseVersion) {
  const match = STABLE_VERSION_PATTERN.exec(typeof baseVersion === "string" ? baseVersion : "")
  if (!match) throw new Error(`Family base version ${JSON.stringify(baseVersion)} must be a plain X.Y.Z version`)
  const [major, minor, patch] = match.slice(1).map(Number)
  if (major < 2 || major > 20) throw new Error(`Family base version major ${major} must be between 2 and 20`)
  if (minor > 99) throw new Error(`Family base version minor ${minor} must be at most 99`)
  if (patch > 99) throw new Error(`Family base version patch ${patch} must be at most 99`)
  return major * BUILD_NUMBER_MAJOR_WEIGHT + minor * BUILD_NUMBER_MINOR_WEIGHT + patch * BUILD_NUMBER_PATCH_WEIGHT
}

// Local and pull-request builds of the app and the ASG client take a sequence
// above every release of their family, derived from the HEAD commit's
// committer time so that the app and the ASG client built from the same commit
// share a number without any shared counter. Minutes wrap the band every 4.9
// days, which covers iterating on a pull request with glasses attached.
export const BUILD_NUMBER_NON_RELEASE_SEQUENCE_BASE = 3_000
const BUILD_NUMBER_NON_RELEASE_SEQUENCE_SPAN = BUILD_NUMBER_MAX_SEQUENCE - BUILD_NUMBER_NON_RELEASE_SEQUENCE_BASE + 1
const BUILD_NUMBER_EPOCH_SECONDS = Date.UTC(2025, 0, 1) / 1000

export function nonReleaseBuildSequence(committerEpochSeconds) {
  if (!Number.isSafeInteger(committerEpochSeconds) || committerEpochSeconds < BUILD_NUMBER_EPOCH_SECONDS) {
    throw new Error(`Commit time ${JSON.stringify(committerEpochSeconds)} must be a Unix time on or after 2025-01-01`)
  }
  const minutes = Math.floor((committerEpochSeconds - BUILD_NUMBER_EPOCH_SECONDS) / 60)
  return BUILD_NUMBER_NON_RELEASE_SEQUENCE_BASE + (minutes % BUILD_NUMBER_NON_RELEASE_SEQUENCE_SPAN)
}

export function nonReleaseBuildNumber(baseVersion, committerEpochSeconds) {
  return familyBuildNumber(baseVersion, nonReleaseBuildSequence(committerEpochSeconds))
}

export function familyBuildNumberWindow(baseVersion) {
  const prefix = familyBuildNumberPrefix(baseVersion)
  return {prefix, first: prefix + 1, last: prefix + BUILD_NUMBER_MAX_SEQUENCE}
}

export function familyBuildNumber(baseVersion, sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > BUILD_NUMBER_MAX_SEQUENCE) {
    throw new Error(`Build sequence ${JSON.stringify(sequence)} must be between 1 and ${BUILD_NUMBER_MAX_SEQUENCE}`)
  }
  return familyBuildNumberPrefix(baseVersion) + sequence
}

export function buildNumberBelongsTo(baseVersion, buildNumber) {
  const window = familyBuildNumberWindow(baseVersion)
  return Number.isSafeInteger(buildNumber) && buildNumber >= window.first && buildNumber <= window.last
}

export function channelForBranch(branch) {
  if (branch === "dev") return "dev"
  if (branch === "staging") return "beta"
  if (branch === "main") return "production"
  throw new Error(`Branch ${JSON.stringify(branch)} is not a coordinated release branch`)
}

export function deriveReleaseIdentity(familyBaseVersion, channel, sequence) {
  validateFamilyBaseVersion(familyBaseVersion)
  if (!CHANNELS.has(channel)) throw new Error(`Unknown release channel ${JSON.stringify(channel)}`)

  if (channel === "production") {
    if (sequence !== undefined && sequence !== null) {
      throw new Error("Production release identities do not accept a prerelease sequence")
    }
    return familyBaseVersion
  }

  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error(`${channel} release sequence must be a positive safe integer`)
  }
  return `${familyBaseVersion}-${channel}.${sequence}`
}

export function releaseSetId(releaseIdentity) {
  return `mentra-${releaseIdentity}`
}

export function dependencyOrder(members) {
  const byName = new Map(members.map((member) => [member.name, member]))
  const permanent = new Set()
  const temporary = new Set()
  const ordered = []

  function visit(name, trail = []) {
    if (permanent.has(name)) return
    if (temporary.has(name)) fail(`dependency cycle: ${[...trail, name].join(" -> ")}`)
    const member = byName.get(name)
    if (!member) fail(`dependency graph references unknown member ${name}`)
    temporary.add(name)
    for (const dependency of member.dependencies) visit(dependency, [...trail, name])
    temporary.delete(name)
    permanent.add(name)
    ordered.push(name)
  }

  for (const member of members) visit(member.name)
  return ordered
}

export function loadReleaseFamily({rootDir = process.cwd(), requireVersionMirrors = false} = {}) {
  const definitionPath = path.join(rootDir, ".github/release-family.json")
  const definition = readJson(definitionPath)
  if (definition.schemaVersion !== 1) fail(`unsupported schemaVersion ${JSON.stringify(definition.schemaVersion)}`)
  requireString(definition.family, "family")
  const versionSource = requireString(definition.versionSource, "versionSource")
  const familyBaseVersion = validateFamilyBaseVersion(readJson(path.join(rootDir, versionSource)).version)
  const changelog = changelogForVersion(rootDir, familyBaseVersion)

  if (!Array.isArray(definition.members) || definition.members.length === 0) fail("members must not be empty")
  const members = []
  const names = new Set()
  const manifests = new Set()
  const packageManifests = new Map()

  for (const [index, rawMember] of definition.members.entries()) {
    const label = `members[${index}]`
    const name = requireString(rawMember?.name, `${label}.name`)
    const manifest = requireString(rawMember?.manifest, `${label}.manifest`)
    const kind = requireString(rawMember?.kind, `${label}.kind`)
    if (!KINDS.has(kind)) fail(`${label}.kind ${JSON.stringify(kind)} is unsupported`)
    if (names.has(name)) fail(`duplicate member name ${name}`)
    if (manifests.has(manifest)) fail(`duplicate member manifest ${manifest}`)
    names.add(name)
    manifests.add(manifest)

    const publishTargets = [...requireUniqueStrings(rawMember.publishTargets, `${label}.publishTargets`)]
    for (const target of publishTargets) {
      if (!PUBLISH_TARGETS.has(target)) fail(`${label}.publishTargets contains unsupported target ${target}`)
    }
    const dependencies = [...requireUniqueStrings(rawMember.dependencies, `${label}.dependencies`)]
    const privateWorkspaceDependencies = rawMember.privateWorkspaceDependencies
      ? [...requireUniqueStrings(rawMember.privateWorkspaceDependencies, `${label}.privateWorkspaceDependencies`)]
      : []
    const packageManifest = readJson(path.join(rootDir, manifest))
    if (packageManifest.name !== name) {
      fail(`${manifest} declares ${JSON.stringify(packageManifest.name)}, expected ${JSON.stringify(name)}`)
    }
    if (requireVersionMirrors && packageManifest.version !== familyBaseVersion) {
      fail(`${manifest} version ${JSON.stringify(packageManifest.version)} does not mirror ${familyBaseVersion}`)
    }
    packageManifests.set(name, packageManifest)
    members.push({
      name,
      manifest,
      kind,
      publishTargets,
      dependencies,
      privateWorkspaceDependencies,
      sourceVersion: packageManifest.version,
    })
  }

  for (const member of members) {
    for (const dependency of member.dependencies) {
      if (!names.has(dependency)) fail(`${member.name} depends on unknown family member ${dependency}`)
      if (dependency === member.name) fail(`${member.name} cannot depend on itself`)
    }
  }

  if (requireVersionMirrors) {
    for (const member of members) {
      const packageManifest = packageManifests.get(member.name)
      const configuredDependencies = new Set(member.dependencies)
      const privateWorkspaceDependencies = new Set(member.privateWorkspaceDependencies)
      const expectedRange = member.name === "mentraos" ? "workspace:*" : familyBaseVersion

      for (const dependency of member.dependencies) {
        const actualRange = packageManifest.dependencies?.[dependency]
        if (actualRange !== expectedRange) {
          fail(
            `${member.manifest} dependencies.${dependency} is ${JSON.stringify(actualRange)}, expected ${JSON.stringify(expectedRange)}`,
          )
        }
      }
      for (const dependency of names) {
        if (packageManifest.peerDependencies?.[dependency] !== undefined) {
          fail(`${member.manifest} must not declare family member ${dependency} as a peerDependency`)
        }
        if (packageManifest.dependencies?.[dependency] !== undefined && !configuredDependencies.has(dependency)) {
          fail(`${member.manifest} depends on ${dependency}, but the release-family graph is missing that edge`)
        }
      }
      for (const dependency of Object.keys(packageManifest.dependencies || {})) {
        if (
          dependency.startsWith("@mentra/") &&
          !names.has(dependency) &&
          !privateWorkspaceDependencies.has(dependency)
        ) {
          fail(
            `${member.manifest} depends on unclassified first-party package ${dependency}; add it to the release family or privateWorkspaceDependencies`,
          )
        }
      }
    }
  }

  const products = [...requireUniqueStrings(definition.products, "products")]
  for (const product of products) {
    const member = members.find((candidate) => candidate.name === product)
    if (!member) fail(`products contains unknown family member ${product}`)
    if (member.kind !== "product") fail(`${product} is listed as a product but has kind ${member.kind}`)
  }
  const productSet = new Set(products)
  for (const member of members) {
    if (member.kind === "product" && !productSet.has(member.name))
      fail(`${member.name} has kind product but is not listed in products`)
  }

  const publicationOrder = dependencyOrder(members)
  return {
    schemaVersion: definition.schemaVersion,
    family: definition.family,
    familyBaseVersion,
    versionSource,
    changelog,
    products,
    members,
    publicationOrder,
  }
}

// The app each channel ships: the dev app on dev, beside the Mentra App on one
// phone, and the Mentra App on beta and production (the monorepo's
// design_docs/platform/releases/dev-app-track/spec.md). The Android package and
// the iOS bundle ID are the same.
export const MENTRA_APP_ID = "com.mentra.mentra"
export const DEV_APP_ID = "com.mentra.mentra.dev"

// A plan made before the dev app shipped the Mentra App on every channel.
export function appIdOf(plan) {
  return plan.native?.appId ?? MENTRA_APP_ID
}

export function createReleasePlan({
  family,
  channel,
  sequence,
  sourceCommit,
  nativeBuildNumber,
  otaInputs = {},
  publicBetaTestflight = false,
  uploadGooglePlay = true,
  playTrack = DEFAULT_PLAY_TRACKS[channel],
}) {
  if (!family?.members || !family?.familyBaseVersion) throw new Error("A validated release family is required")
  if (typeof playTrack !== "string" || !/^[a-z][a-z0-9-]*$/.test(playTrack)) {
    throw new Error(`Invalid Google Play track ${JSON.stringify(playTrack)}`)
  }
  const changelog = validateChangelog(family.changelog, family.familyBaseVersion)
  if (!CHANNELS.has(channel)) throw new Error(`Unknown release channel ${JSON.stringify(channel)}`)
  if (typeof uploadGooglePlay !== "boolean" || (!uploadGooglePlay && channel !== "dev")) {
    throw new Error("Google Play uploads may only be disabled for dev releases")
  }
  if (typeof sourceCommit !== "string" || !COMMIT_PATTERN.test(sourceCommit)) {
    throw new Error("sourceCommit must be a full lowercase Git commit SHA")
  }
  if (!buildNumberBelongsTo(family.familyBaseVersion, nativeBuildNumber)) {
    throw new Error(
      `nativeBuildNumber ${JSON.stringify(nativeBuildNumber)} does not belong to family ${family.familyBaseVersion}`,
    )
  }
  if (nativeBuildNumber - familyBuildNumberPrefix(family.familyBaseVersion) > BUILD_NUMBER_RELEASE_SEQUENCE_LIMIT) {
    throw new Error(
      `nativeBuildNumber ${nativeBuildNumber} is outside the release band of family ${family.familyBaseVersion}`,
    )
  }

  const releaseIdentity = deriveReleaseIdentity(family.familyBaseVersion, channel, sequence)
  const members = Object.fromEntries(
    family.members.map((member) => [
      member.name,
      {
        version: releaseIdentity,
        kind: member.kind,
        manifest: member.manifest,
        publishTargets:
          member.name === "mentraos" && !uploadGooglePlay
            ? member.publishTargets.filter((target) => target !== "google-play")
            : member.publishTargets,
        dependencies: Object.fromEntries(member.dependencies.map((dependency) => [dependency, releaseIdentity])),
        privateWorkspaceDependencies: member.privateWorkspaceDependencies,
      },
    ]),
  )

  return {
    schemaVersion: 1,
    releaseSetId: releaseSetId(releaseIdentity),
    familyBaseVersion: family.familyBaseVersion,
    changelog: {...changelog},
    releaseIdentity,
    artifactContainerTag:
      channel === "production" ? `mentra-v${releaseIdentity}` : `mentra-builds-v${family.familyBaseVersion}`,
    artifactContainerName:
      channel === "production" ? `Mentra ${releaseIdentity}` : `Mentra ${family.familyBaseVersion} development builds`,
    channel,
    sequence: channel === "production" ? null : sequence,
    sourceCommit,
    native: {
      appId: channel === "dev" ? DEV_APP_ID : MENTRA_APP_ID,
      marketingVersion: family.familyBaseVersion,
      buildNumber: nativeBuildNumber,
      // The Play destination is frozen in the plan; the record must publish there.
      playTrack,
      ...(!uploadGooglePlay ? {googlePlayUpload: false} : {}),
      ...(channel === "beta" && publicBetaTestflight
        ? {testflight: {group: "Mentra Staging Public", audience: "external"}}
        : {}),
    },
    products: Object.fromEntries(family.products.map((product) => [product, releaseIdentity])),
    members,
    publicationOrder: family.publicationOrder,
    artifactNames: {
      releasePlan: `mentra-release-plan-${releaseIdentity}.json`,
      releaseManifest: `mentra-release-${releaseIdentity}.json`,
      otaManifest: `mentra-ota-${releaseIdentity}.json`,
      // Dev releases publish no portable OTA bundle. Beta releases build one;
      // production publishes a byte-identical copy of the promoted beta's.
      ...(channel === "dev" ? {} : {otaBundle: `mentra-live-ota-bundle-${releaseIdentity}.zip`}),
      asgSelection: `mentra-live-asg-selection-${releaseIdentity}.json`,
      androidApp: `mentraos-${releaseIdentity}-android.apk`,
      androidStoreApp: `mentraos-${releaseIdentity}-android.aab`,
      iosApp: `mentraos-${releaseIdentity}-ios.ipa`,
      iosSdkArchive: `mentra-bluetooth-sdk-ios-${releaseIdentity}.tar`,
      enginePackage: `mentra-engine-${releaseIdentity}.tgz`,
    },
    otaInputs,
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    )
  }
  return value
}

export function serializeReleaseRecord(record) {
  return `${JSON.stringify(canonicalize(record), null, 2)}\n`
}

export function releaseRecordSha256(record) {
  return createHash("sha256").update(serializeReleaseRecord(record)).digest("hex")
}

export function requirePublicHttpsUrl(value, label) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }
  if (parsed.protocol !== "https:") throw new Error(`${label} must use HTTPS`)
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(`${label} must be credential-free HTTPS without a fragment`)
  }
  return parsed.toString()
}

function validatePublication(publication, label, statuses = PUBLICATION_STATUSES) {
  if (!publication || typeof publication !== "object") throw new Error(`${label} is missing`)
  if (!statuses.has(publication.status)) {
    throw new Error(`${label}.status must be ${[...statuses].join(", ")}`)
  }
  requireString(publication.coordinate, `${label}.coordinate`)
  requirePublicHttpsUrl(publication.url, `${label}.url`)
  requirePublicHttpsUrl(publication.provenanceUrl, `${label}.provenanceUrl`)
  if (!SHA256_PATTERN.test(publication.sha256)) {
    throw new Error(`${label}.sha256 must be a lowercase SHA-256 digest`)
  }
  return publication
}

// Where each channel publishes on Google Play unless the plan says otherwise.
export const DEFAULT_PLAY_TRACKS = Object.freeze({dev: "internal", beta: "beta", production: "production"})
// Plans made before the destination was frozen published betas to Internal App
// Sharing for a while (#4037); their archived records still validate.
const LEGACY_PLAY_TRACKS = Object.freeze({
  dev: ["internal"],
  beta: ["beta", "internal-app-sharing"],
  production: ["production"],
})

export function expectedPlayTracks(plan) {
  if (plan.native?.playTrack !== undefined) return [plan.native.playTrack]
  return LEGACY_PLAY_TRACKS[plan.channel] ?? []
}

// Google Play's largest accepted version code.
export const ANDROID_MAX_VERSION_CODE = 2_100_000_000

// The Android build may carry a code two above a testing track's floor instead
// of the family number (see resolve-android-version-code.mjs); the results say so.
// An app reused from an earlier release (native.androidFrom, native.iosFrom: release-compile.mjs reuse-app)
// keeps that release's build numbers, below this release's.
export function androidBuildNumberOf(plan, results) {
  const declared = results?.native?.androidBuildNumber
  if (declared === undefined) return plan.native.buildNumber
  const floor = results.native.androidFrom ? 1 : plan.native.buildNumber
  if (!Number.isSafeInteger(declared) || declared < floor) {
    throw new Error(`native.androidBuildNumber ${JSON.stringify(declared)} is below the family build number`)
  }
  if (declared > ANDROID_MAX_VERSION_CODE) {
    throw new Error(`native.androidBuildNumber ${declared} exceeds ${ANDROID_MAX_VERSION_CODE}`)
  }
  return declared
}

function iosBuildNumberOf(plan, results) {
  const {iosBuildNumber, iosFrom} = results?.native ?? {}
  if (!iosFrom) return plan.native.buildNumber
  if (!Number.isSafeInteger(iosBuildNumber) || iosBuildNumber < 1 || iosBuildNumber >= plan.native.buildNumber)
    throw new Error(`native.iosBuildNumber ${JSON.stringify(iosBuildNumber)} is not an earlier release's`)
  return iosBuildNumber
}

function expectedPublicationCoordinate(plan, memberName, target, results) {
  const version = plan.members[memberName].version
  if (target === "npm") return `${memberName}@${version}`
  if (target === "maven-central") return `com.mentraglass:bluetooth-sdk:${version}`
  if (target === "swift-package-manager") return `Mentra-Community/mentra-bluetooth-sdk-ios@${version}`
  const channels = {
    dev: {appStore: "Mentra Dev"},
    beta: {appStore: "Mentra Staging"},
    production: {appStore: "App Store"},
  }
  const selected = channels[plan.channel]
  if (!selected) throw new Error(`Unknown release channel ${JSON.stringify(plan.channel)}`)
  if (target === "google-play") {
    const code = androidBuildNumberOf(plan, results)
    const tracks = expectedPlayTracks(plan)
    // A record names one destination; a legacy plan allows its historical ones.
    const actual = results?.publications?.[memberName]?.[target]?.coordinate
    const track = tracks.find((candidate) => actual === `${appIdOf(plan)}:${code}:${candidate}`) ?? tracks[0]
    return `${appIdOf(plan)}:${code}:${track}`
  }
  if (target === "app-store-connect") {
    const group = plan.native.testflight?.group || selected.appStore
    if (
      plan.native.testflight &&
      (plan.channel !== "beta" || group !== "Mentra Staging Public" || plan.native.testflight.audience !== "external")
    ) {
      throw new Error("Invalid MentraOS public TestFlight policy")
    }
    return `${appIdOf(plan)}:${plan.native.marketingVersion}:${iosBuildNumberOf(plan, results)}:${group}`
  }
  throw new Error(`Unknown publication target ${JSON.stringify(target)}`)
}

function requiredArtifactCoordinates(plan) {
  const keys =
    plan.channel === "production"
      ? ["enginePackage"]
      : [
          ...(plan.channel === "beta" ? ["otaBundle"] : []),
          "asgSelection",
          "androidApp",
          "androidStoreApp",
          "iosApp",
          "enginePackage",
        ]
  return keys.map((key) => {
    const coordinate = plan.artifactNames?.[key]
    if (typeof coordinate !== "string" || coordinate.length === 0) {
      throw new Error(`Release plan is missing required artifact name ${key}`)
    }
    return coordinate
  })
}

export function finalizeReleaseManifest({plan, results, completedAt}) {
  if (!plan?.releaseSetId || !plan?.members) throw new Error("A generated release plan is required")
  if (results?.releaseSetId !== plan.releaseSetId) throw new Error("Publication results do not match the release set")
  const completed = new Date(completedAt)
  if (!completedAt || Number.isNaN(completed.valueOf()) || completed.toISOString() !== completedAt) {
    throw new Error("completedAt must be an ISO-8601 UTC timestamp")
  }
  if (
    plan.native?.marketingVersion !== plan.familyBaseVersion ||
    !Number.isSafeInteger(plan.native?.buildNumber) ||
    plan.native.buildNumber < 1
  ) {
    throw new Error("Release plan has invalid native build identity")
  }
  const changelog = validateChangelog(plan.changelog, plan.familyBaseVersion)
  const androidBuildNumber = androidBuildNumberOf(plan, results)

  const publications = {}
  for (const [memberName, member] of Object.entries(plan.members)) {
    const memberResults = results.publications?.[memberName]
    if (!memberResults || typeof memberResults !== "object") {
      throw new Error(`Missing publication results for ${memberName}`)
    }
    publications[memberName] = {}
    for (const target of member.publishTargets) {
      const label = `publications.${memberName}.${target}`
      const publication = validatePublication(
        memberResults[target],
        label,
        target === "google-play" ? GOOGLE_PLAY_STATUSES : PUBLICATION_STATUSES,
      )
      const expected = expectedPublicationCoordinate(plan, memberName, target, results)
      if (publication.coordinate !== expected) {
        throw new Error(`${label}.coordinate must be ${expected}`)
      }
      if (memberName === "mentraos" && target === "app-store-connect" && plan.native.testflight) {
        validateMentraosTestflightDistribution(plan, plan.native.testflight.group, publication.testflight)
      }
      publications[memberName][target] = publication
    }
  }

  const otaManifest = validatePublication(results.otaManifest, "otaManifest")
  if (plan.channel === "production" && otaManifest.status !== "promoted") {
    throw new Error("Production OTA manifest must be promoted from the selected beta")
  }
  if (plan.channel !== "production" && otaManifest.coordinate !== plan.artifactNames.otaManifest) {
    throw new Error(`otaManifest.coordinate must be ${plan.artifactNames.otaManifest}`)
  }
  if (!Array.isArray(results.artifacts)) throw new Error("artifacts must be an array")
  const artifacts = results.artifacts.map((artifact, index) => validatePublication(artifact, `artifacts[${index}]`))
  const artifactCoordinates = new Set()
  for (const artifact of artifacts) {
    if (artifactCoordinates.has(artifact.coordinate)) {
      throw new Error(`artifacts contains duplicate coordinate ${artifact.coordinate}`)
    }
    artifactCoordinates.add(artifact.coordinate)
  }
  for (const coordinate of requiredArtifactCoordinates(plan)) {
    if (!artifactCoordinates.has(coordinate)) throw new Error(`Missing required artifact ${coordinate}`)
  }
  const cloud = validateCloudV2DeploymentRecord({plan, record: results.cloud})
  const runtimeImage =
    plan.channel === "production" ? undefined : validateRuntimeImageRecord({plan, record: results.runtimeImage})

  // Preserve a recorded deployment when reading an immutable manifest; new releases do not require one.
  const privateDeployment = results.privateDeployment === undefined ? undefined
    : validatePrivateDeploymentRecord({plan, record: results.privateDeployment, runtimeImage})

  let promotion
  if (plan.channel === "production") {
    promotion = results.promotion
    if (
      !promotion ||
      promotion.selectedBetaReleaseSetId !== plan.promotion?.selectedBetaReleaseSetId ||
      promotion.selectedBetaIdentity !== plan.promotion?.selectedBetaIdentity ||
      promotion.selectedBetaManifest?.url !== plan.promotion?.selectedBetaManifest?.url ||
      promotion.selectedBetaManifest?.sha256 !== plan.promotion?.selectedBetaManifest?.sha256
    ) {
      throw new Error("Production release is missing its exact selected beta provenance")
    }
    requirePublicHttpsUrl(promotion.selectedBetaManifest.url, "promotion.selectedBetaManifest.url")
    if (!SHA256_PATTERN.test(promotion.selectedBetaManifest.sha256)) {
      throw new Error("promotion.selectedBetaManifest.sha256 must be a lowercase SHA-256 digest")
    }
  }

  return {
    schemaVersion: 1,
    releaseSetId: plan.releaseSetId,
    familyBaseVersion: plan.familyBaseVersion,
    changelog,
    releaseIdentity: plan.releaseIdentity,
    channel: plan.channel,
    sourceCommit: plan.sourceCommit,
    native: {
      ...plan.native,
      ...(androidBuildNumber === plan.native.buildNumber ? {} : {androidBuildNumber}),
      ...Object.fromEntries(["androidFrom", "iosBuildNumber", "iosFrom"].filter((k) => results.native?.[k] !== undefined)
        .map((k) => [k, results.native[k]])),
    },
    completedAt,
    releasePlanSha256: releaseRecordSha256(plan),
    publications,
    otaManifest,
    artifacts,
    cloud,
    ...(runtimeImage ? {runtimeImage} : {}),
    ...(privateDeployment ? {privateDeployment} : {}),
    ...(promotion ? {promotion} : {}),
  }
}
