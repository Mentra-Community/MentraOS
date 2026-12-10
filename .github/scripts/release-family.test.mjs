import assert from "node:assert/strict"
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import path from "node:path"
import test from "node:test"
import {fileURLToPath} from "node:url"

import {
  androidBuildNumberOf,
  channelForBranch,
  createReleasePlan,
  dependencyOrder,
  deriveReleaseIdentity,
  finalizeReleaseManifest,
  familyBuildNumber,
  expectedPlayTracks,
  loadReleaseFamily,
  releaseRecordSha256,
  requirePublicHttpsUrl,
  serializeReleaseRecord,
} from "./release-family.mjs"
import {cloudRecordForPlan} from "./coordinated-cloud-v2-test-helpers.mjs"
import {runtimeImageRecordForPlan} from "./coordinated-runtime-image-test-helpers.mjs"

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const repositoryVersion = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")).version

function writeChangelog(root, version = "3.1.0") {
  mkdirSync(path.join(root, "changelogs"), {recursive: true})
  writeFileSync(path.join(root, "changelogs", version + ".md"), "Release notes")
}

test("accepts only credential-free public HTTPS URLs without fragments", () => {
  assert.equal(
    requirePublicHttpsUrl("https://artifacts.example.com/file?q=1", "artifact"),
    "https://artifacts.example.com/file?q=1",
  )
  assert.throws(() => requirePublicHttpsUrl("http://artifacts.example.com/file", "artifact"), /must use HTTPS/)
  assert.throws(
    () => requirePublicHttpsUrl("https://token@artifacts.example.com/file", "artifact"),
    /credential-free HTTPS/,
  )
  assert.throws(
    () => requirePublicHttpsUrl("https://artifacts.example.com/file#sha256", "artifact"),
    /without a fragment/,
  )
})

test("loads the repository release family and derives dependency-first publication order", () => {
  const family = loadReleaseFamily({rootDir: repositoryRoot, requireVersionMirrors: true})
  const repositoryVersion = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")).version

  assert.equal(family.familyBaseVersion, repositoryVersion)
  assert.equal(family.changelog.version, repositoryVersion)
  assert.equal(family.changelog.path, `changelogs/${repositoryVersion}.md`)
  assert.match(family.changelog.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(family.products, ["mentraos", "@mentra/engine", "@mentra/bluetooth-sdk"])
  assert.equal(family.members.length, 10)
  assert.ok(
    family.publicationOrder.indexOf("@mentra/cloud-protocol") <
      family.publicationOrder.indexOf("@mentra/bluetooth-sdk"),
  )
  assert.ok(
    family.publicationOrder.indexOf("@mentra/glasses-media") < family.publicationOrder.indexOf("@mentra/acs-meeting"),
  )
  assert.ok(family.publicationOrder.indexOf("@mentra/jspolyfill") < family.publicationOrder.indexOf("@mentra/crust"))
  assert.ok(
    family.publicationOrder.indexOf("@mentra/bluetooth-sdk") < family.publicationOrder.indexOf("@mentra/engine"),
  )
  assert.equal(
    family.members.some((member) => member.name === "@mentra/types"),
    false,
  )
  assert.ok(family.publicationOrder.indexOf("@mentra/engine") < family.publicationOrder.indexOf("mentraos"))
})

test("requires release notes for the active family base version", () => {
  const root = mkdtempSync(path.join(tmpdir(), "mentra-release-family-"))
  mkdirSync(path.join(root, ".github"), {recursive: true})
  writeFileSync(path.join(root, "package.json"), JSON.stringify({name: "product", version: "3.1.0"}))
  writeFileSync(
    path.join(root, ".github/release-family.json"),
    JSON.stringify({
      schemaVersion: 1,
      family: "mentra",
      versionSource: "package.json",
      products: ["product"],
      members: [
        {
          name: "product",
          manifest: "package.json",
          kind: "product",
          publishTargets: ["npm"],
          dependencies: [],
        },
      ],
    }),
  )

  assert.throws(() => loadReleaseFamily({rootDir: root}), /missing changelogs\/3\.1\.0\.md/)
})

test("maps release branches and derives one ecosystem-neutral identity", () => {
  assert.equal(channelForBranch("dev"), "dev")
  assert.equal(channelForBranch("staging"), "beta")
  assert.equal(channelForBranch("main"), "production")
  assert.equal(deriveReleaseIdentity("3.1.0", "dev", 184), "3.1.0-dev.184")
  assert.equal(deriveReleaseIdentity("3.1.0", "beta", 57), "3.1.0-beta.57")
  assert.equal(deriveReleaseIdentity("3.1.0", "production"), "3.1.0")
  assert.throws(() => channelForBranch("feature/example"), /not a coordinated release branch/)
  assert.throws(() => deriveReleaseIdentity("3.1.0", "beta", 0), /positive safe integer/)
  assert.throws(() => deriveReleaseIdentity("3.1.0-beta.1", "beta", 2), /plain X.Y.Z/)
})

test("creates a deterministic release plan with exact dependency versions", () => {
  const family = loadReleaseFamily({rootDir: repositoryRoot})
  const plan = createReleasePlan({
    family,
    channel: "beta",
    sequence: 57,
    sourceCommit: "a".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 57),
    otaInputs: {firmwareManifest: "firmware_live.json"},
  })
  const baseVersion = family.familyBaseVersion
  const releaseIdentity = `${baseVersion}-beta.57`

  assert.equal(plan.releaseSetId, `mentra-${releaseIdentity}`)
  assert.equal(plan.artifactContainerTag, `mentra-builds-v${baseVersion}`)
  assert.equal(plan.artifactContainerName, `Mentra ${baseVersion} development builds`)
  assert.equal(plan.native.marketingVersion, baseVersion)
  assert.equal(plan.native.buildNumber, familyBuildNumber(family.familyBaseVersion, 57))
  assert.deepEqual(plan.changelog, family.changelog)
  assert.equal(plan.products["@mentra/engine"], releaseIdentity)
  assert.equal(plan.members["@mentra/engine"].dependencies["@mentra/bluetooth-sdk"], releaseIdentity)
  assert.equal(plan.members["@mentra/bluetooth-sdk"].publishTargets.length, 3)
  assert.equal(plan.members["@mentra/bluetooth-sdk"].dependencies["@mentra/cloud-protocol"], releaseIdentity)
  assert.equal(plan.artifactNames.otaManifest, `mentra-ota-${releaseIdentity}.json`)
  assert.equal(plan.artifactNames.otaBundle, `mentra-live-ota-bundle-${releaseIdentity}.zip`)
  assert.equal(plan.artifactNames.asgSelection, `mentra-live-asg-selection-${releaseIdentity}.json`)
  assert.equal(plan.artifactNames.androidStoreApp, `mentraos-${releaseIdentity}-android.aab`)
  assert.equal(plan.artifactNames.iosSdkArchive, `mentra-bluetooth-sdk-ios-${releaseIdentity}.tar`)
  assert.equal(plan.otaInputs.firmwareManifest, "firmware_live.json")

  const productionPlan = createReleasePlan({
    family,
    channel: "production",
    sourceCommit: "b".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 57),
  })
  assert.equal(productionPlan.artifactContainerTag, `mentra-v${baseVersion}`)
  assert.equal(productionPlan.artifactContainerName, `Mentra ${baseVersion}`)
})

test("serializes records canonically and finalizes only complete release results", () => {
  const family = loadReleaseFamily({rootDir: repositoryRoot})
  const plan = createReleasePlan({
    family,
    channel: "beta",
    sequence: 57,
    sourceCommit: "a".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 57),
  })
  const publication = (coordinate) => ({
    status: "published",
    coordinate,
    url: `https://artifacts.example.com/${encodeURIComponent(coordinate)}`,
    sha256: "b".repeat(64),
    provenanceUrl: "https://github.com/Mentra-Community/MentraOS/attestations/123",
  })
  const expectedCoordinates = {
    "npm": (name) => `${name}@${plan.releaseIdentity}`,
    "maven-central": () => `com.mentraglass:bluetooth-sdk:${plan.releaseIdentity}`,
    "swift-package-manager": () => `Mentra-Community/mentra-bluetooth-sdk-ios@${plan.releaseIdentity}`,
    "google-play": () => `com.mentra.mentra:${plan.native.buildNumber}:beta`,
    "app-store-connect": () =>
      `com.mentra.mentra:${plan.native.marketingVersion}:${plan.native.buildNumber}:Mentra Staging`,
  }
  const publications = Object.fromEntries(
    Object.entries(plan.members).map(([name, member]) => [
      name,
      Object.fromEntries(
        member.publishTargets.map((target) => [target, publication(expectedCoordinates[target](name))]),
      ),
    ]),
  )
  const results = {
    releaseSetId: plan.releaseSetId,
    cloud: cloudRecordForPlan(plan),
    runtimeImage: runtimeImageRecordForPlan(plan),
    publications,
    otaManifest: publication(plan.artifactNames.otaManifest),
    artifacts: [
      publication(plan.artifactNames.asgSelection),
      publication(plan.artifactNames.otaBundle),
      publication(plan.artifactNames.androidApp),
      publication(plan.artifactNames.androidStoreApp),
      publication(plan.artifactNames.iosApp),
      publication(plan.artifactNames.enginePackage),
    ],
  }

  const manifest = finalizeReleaseManifest({plan, results, completedAt: "2026-08-24T20:00:00.000Z"})
  assert.equal(manifest.releasePlanSha256, releaseRecordSha256(plan))
  assert.equal(manifest.publications["@mentra/engine"].npm.coordinate, `@mentra/engine@${plan.releaseIdentity}`)
  assert.deepEqual(manifest.native, plan.native)
  assert.deepEqual(manifest.changelog, plan.changelog)
  assert.equal(manifest.cloud.environment, "staging")
  assert.equal(manifest.runtimeImage.reference, `ghcr.io/mentra-community/mentra-cloud@sha256:${"8".repeat(64)}`)
  // An app reused unchanged from an earlier release keeps that release's store builds.
  const earlier = plan.native.buildNumber - 5
  const reused = structuredClone(results)
  reused.native = {androidBuildNumber: earlier, androidFrom: "earlier", iosBuildNumber: earlier, iosFrom: "earlier"}
  reused.publications.mentraos["google-play"].coordinate = `com.mentra.mentra:${earlier}:beta`
  reused.publications.mentraos["app-store-connect"].coordinate =
    `com.mentra.mentra:${plan.native.marketingVersion}:${earlier}:Mentra Staging`
  const reusedManifest = finalizeReleaseManifest({plan, results: reused, completedAt: "2026-08-24T20:00:00.000Z"})
  assert.deepEqual(reusedManifest.native, {...plan.native, ...reused.native})
  // Not this release's build number, and none above it: only an earlier release's.
  assert.throws(() => finalizeReleaseManifest({plan, results: {...reused, native: {...reused.native, iosFrom: undefined}},
    completedAt: "2026-08-24T20:00:00.000Z"}), /app-store-connect\.coordinate must be/)
  assert.throws(() => finalizeReleaseManifest({plan, results: {...reused, native: {...reused.native, androidFrom: undefined}},
    completedAt: "2026-08-24T20:00:00.000Z"}), /below the family build number/)
  const publicPlan = createReleasePlan({
    family,
    channel: "beta",
    sequence: 57,
    sourceCommit: "a".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 57),
    publicBetaTestflight: true,
  })
  assert.deepEqual(publicPlan.native.testflight, {group: "Mentra Staging Public", audience: "external"})
  const publicResults = structuredClone(results)
  const ios = publicResults.publications.mentraos["app-store-connect"]
  ios.coordinate = `com.mentra.mentra:${publicPlan.native.marketingVersion}:${publicPlan.native.buildNumber}:Mentra Staging Public`
  assert.throws(
    () => finalizeReleaseManifest({plan: publicPlan, results: publicResults, completedAt: "2026-08-24T20:00:00.000Z"}),
    /distribution evidence/,
  )
  ios.testflight = {
    group: "Mentra Staging Public",
    audience: "external",
    status: "submitted",
    buildId: "build-1",
    installUrl: "https://testflight.apple.com/join/public123",
    reviewState: "WAITING_FOR_REVIEW",
  }
  const publicManifest = finalizeReleaseManifest({
    plan: publicPlan,
    results: publicResults,
    completedAt: "2026-08-24T20:00:00.000Z",
  })
  assert.equal(publicManifest.publications.mentraos["app-store-connect"].testflight.status, "submitted")
  ios.testflight.status = "available"
  assert.throws(
    () => finalizeReleaseManifest({plan: publicPlan, results: publicResults, completedAt: "2026-08-24T20:00:00.000Z"}),
    /approved review/,
  )
  ios.testflight.reviewState = "APPROVED"
  const approvedManifest = finalizeReleaseManifest({
    plan: publicPlan,
    results: publicResults,
    completedAt: "2026-08-24T20:00:00.000Z",
  })
  assert.equal(approvedManifest.publications.mentraos["app-store-connect"].testflight.status, "available")
  ios.testflight.status = "skipped"
  ios.testflight.reviewState = "IN_REVIEW"
  assert.throws(
    () => finalizeReleaseManifest({plan: publicPlan, results: publicResults, completedAt: "2026-08-24T20:00:00.000Z"}),
    /identify its reason/,
  )
  ios.testflight.skipReason = "external_review_pending"
  const skippedManifest = finalizeReleaseManifest({
    plan: publicPlan,
    results: publicResults,
    completedAt: "2026-08-24T20:00:00.000Z",
  })
  assert.equal(skippedManifest.publications.mentraos["app-store-connect"].testflight.status, "skipped")
  assert.equal(
    skippedManifest.publications.mentraos["app-store-connect"].testflight.skipReason,
    "external_review_pending",
  )
  assert.equal(
    createReleasePlan({
      family,
      channel: "dev",
      sequence: 57,
      sourceCommit: "a".repeat(40),
      nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 57),
      publicBetaTestflight: true,
    }).native.testflight,
    undefined,
  )
  assert.equal(serializeReleaseRecord({z: 1, a: 2}), '{\n  "a": 2,\n  "z": 1\n}\n')

  const incompletePlan = structuredClone(plan)
  delete incompletePlan.artifactNames.androidStoreApp
  assert.throws(
    () => finalizeReleaseManifest({plan: incompletePlan, results, completedAt: "2026-08-24T20:00:00.000Z"}),
    /missing required artifact name androidStoreApp/,
  )

  delete results.publications["@mentra/bluetooth-sdk"]["maven-central"]
  assert.throws(
    () => finalizeReleaseManifest({plan, results, completedAt: "2026-08-24T20:00:00.000Z"}),
    /publications\.@mentra\/bluetooth-sdk\.maven-central is missing/,
  )

  results.publications["@mentra/bluetooth-sdk"]["maven-central"] = publication(
    `com.mentraglass:bluetooth-sdk:${family.familyBaseVersion}-beta.56`,
  )
  assert.throws(
    () => finalizeReleaseManifest({plan, results, completedAt: "2026-08-24T20:00:00.000Z"}),
    new RegExp(`coordinate must be com\\.mentraglass:bluetooth-sdk:${plan.releaseIdentity.replaceAll(".", "\\.")}`),
  )

  results.publications["@mentra/bluetooth-sdk"]["maven-central"] = publication(
    `com.mentraglass:bluetooth-sdk:${plan.releaseIdentity}`,
  )
  results.artifacts = results.artifacts.filter((artifact) => artifact.coordinate !== plan.artifactNames.iosApp)
  assert.throws(
    () => finalizeReleaseManifest({plan, results, completedAt: "2026-08-24T20:00:00.000Z"}),
    new RegExp(`Missing required artifact ${plan.artifactNames.iosApp}`),
  )

  results.artifacts.push(publication(plan.artifactNames.iosApp), publication(plan.artifactNames.iosApp))
  assert.throws(
    () => finalizeReleaseManifest({plan, results, completedAt: "2026-08-24T20:00:00.000Z"}),
    new RegExp(`artifacts contains duplicate coordinate ${plan.artifactNames.iosApp}`),
  )
})

test("rejects unknown dependencies and dependency cycles", () => {
  assert.throws(
    () => dependencyOrder([{name: "a", dependencies: ["missing"]}]),
    /dependency graph references unknown member missing/,
  )
  assert.throws(
    () =>
      dependencyOrder([
        {name: "a", dependencies: ["b"]},
        {name: "b", dependencies: ["a"]},
      ]),
    /dependency cycle: a -> b -> a/,
  )
})

test("can require package manifests to mirror the family base during activation", () => {
  const root = mkdtempSync(path.join(tmpdir(), "mentra-release-family-"))
  mkdirSync(path.join(root, ".github"), {recursive: true})
  mkdirSync(path.join(root, "packages/example"), {recursive: true})
  writeChangelog(root)
  writeFileSync(path.join(root, "package.json"), JSON.stringify({version: "3.1.0"}))
  writeFileSync(path.join(root, "packages/example/package.json"), JSON.stringify({name: "example", version: "3.0.0"}))
  writeFileSync(
    path.join(root, ".github/release-family.json"),
    JSON.stringify({
      schemaVersion: 1,
      family: "mentra",
      versionSource: "package.json",
      products: ["example"],
      members: [
        {
          name: "example",
          manifest: "packages/example/package.json",
          kind: "product",
          publishTargets: ["npm"],
          dependencies: [],
        },
      ],
    }),
  )

  assert.throws(() => loadReleaseFamily({rootDir: root, requireVersionMirrors: true}), /does not mirror 3.1.0/)
})

test("requires exact regular dependencies between activated public family packages", () => {
  const root = mkdtempSync(path.join(tmpdir(), "mentra-release-family-"))
  mkdirSync(path.join(root, ".github"), {recursive: true})
  mkdirSync(path.join(root, "packages/base"), {recursive: true})
  mkdirSync(path.join(root, "packages/product"), {recursive: true})
  writeChangelog(root)
  writeFileSync(path.join(root, "package.json"), JSON.stringify({version: "3.1.0"}))
  writeFileSync(path.join(root, "packages/base/package.json"), JSON.stringify({name: "base", version: "3.1.0"}))
  writeFileSync(
    path.join(root, "packages/product/package.json"),
    JSON.stringify({name: "product", version: "3.1.0", dependencies: {base: "^3.1.0"}}),
  )
  writeFileSync(
    path.join(root, ".github/release-family.json"),
    JSON.stringify({
      schemaVersion: 1,
      family: "mentra",
      versionSource: "package.json",
      products: ["product"],
      members: [
        {
          name: "base",
          manifest: "packages/base/package.json",
          kind: "package",
          publishTargets: ["npm"],
          dependencies: [],
        },
        {
          name: "product",
          manifest: "packages/product/package.json",
          kind: "product",
          publishTargets: ["npm"],
          dependencies: ["base"],
        },
      ],
    }),
  )

  assert.throws(
    () => loadReleaseFamily({rootDir: root, requireVersionMirrors: true}),
    /dependencies\.base is "\^3\.1\.0", expected "3\.1\.0"/,
  )
})

test("rejects family dependencies hidden from the configured graph or declared as peers", () => {
  const root = mkdtempSync(path.join(tmpdir(), "mentra-release-family-"))
  mkdirSync(path.join(root, ".github"), {recursive: true})
  mkdirSync(path.join(root, "packages/base"), {recursive: true})
  mkdirSync(path.join(root, "packages/product"), {recursive: true})
  writeChangelog(root)
  writeFileSync(path.join(root, "package.json"), JSON.stringify({version: "3.1.0"}))
  writeFileSync(path.join(root, "packages/base/package.json"), JSON.stringify({name: "base", version: "3.1.0"}))
  writeFileSync(
    path.join(root, "packages/product/package.json"),
    JSON.stringify({name: "product", version: "3.1.0", dependencies: {base: "3.1.0"}}),
  )
  const familyDefinition = {
    schemaVersion: 1,
    family: "mentra",
    versionSource: "package.json",
    products: ["product"],
    members: [
      {
        name: "base",
        manifest: "packages/base/package.json",
        kind: "package",
        publishTargets: ["npm"],
        dependencies: [],
      },
      {
        name: "product",
        manifest: "packages/product/package.json",
        kind: "product",
        publishTargets: ["npm"],
        dependencies: [],
      },
    ],
  }
  writeFileSync(path.join(root, ".github/release-family.json"), JSON.stringify(familyDefinition))

  assert.throws(
    () => loadReleaseFamily({rootDir: root, requireVersionMirrors: true}),
    /depends on base, but the release-family graph is missing that edge/,
  )

  familyDefinition.members[1].dependencies = ["base"]
  writeFileSync(path.join(root, ".github/release-family.json"), JSON.stringify(familyDefinition))
  writeFileSync(
    path.join(root, "packages/product/package.json"),
    JSON.stringify({
      name: "product",
      version: "3.1.0",
      dependencies: {base: "3.1.0"},
      peerDependencies: {base: "3.1.0"},
    }),
  )
  assert.throws(
    () => loadReleaseFamily({rootDir: root, requireVersionMirrors: true}),
    /must not declare family member base as a peerDependency/,
  )

  writeFileSync(
    path.join(root, "packages/product/package.json"),
    JSON.stringify({
      name: "product",
      version: "3.1.0",
      dependencies: {"base": "3.1.0", "@mentra/outside": "workspace:*"},
    }),
  )
  assert.throws(
    () => loadReleaseFamily({rootDir: root, requireVersionMirrors: true}),
    /unclassified first-party package @mentra\/outside/,
  )

  familyDefinition.members[1].privateWorkspaceDependencies = ["@mentra/outside"]
  writeFileSync(path.join(root, ".github/release-family.json"), JSON.stringify(familyDefinition))
  assert.doesNotThrow(() => loadReleaseFamily({rootDir: root, requireVersionMirrors: true}))
})

test("a manifest carries the Android build's version code when a testing track floor raised it", () => {
  const family = loadReleaseFamily({rootDir: repositoryRoot})
  const plan = createReleasePlan({
    family,
    channel: "beta",
    sequence: 57,
    sourceCommit: "a".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 57),
  })
  const publication = (coordinate) => ({
    status: "published",
    coordinate,
    url: `https://artifacts.example.com/${encodeURIComponent(coordinate)}`,
    sha256: "b".repeat(64),
    provenanceUrl: "https://github.com/Mentra-Community/MentraOS/attestations/123",
  })
  const results = {
    releaseSetId: plan.releaseSetId,
    native: {androidBuildNumber: 310000213},
    publications: {},
    otaManifest: publication(plan.artifactNames.otaManifest),
    artifacts: ["asgSelection", "otaBundle", "androidApp", "androidStoreApp", "iosApp", "enginePackage"].map((key) =>
      publication(plan.artifactNames[key]),
    ),
    cloud: cloudRecordForPlan(plan),
    runtimeImage: runtimeImageRecordForPlan(plan),
  }
  for (const [name, member] of Object.entries(plan.members)) {
    results.publications[name] = {}
    for (const target of member.publishTargets) {
      const coordinate =
        target === "google-play"
          ? "com.mentra.mentra:310000213:beta"
          : target === "app-store-connect"
            ? `com.mentra.mentra:${plan.native.marketingVersion}:${plan.native.buildNumber}:Mentra Staging`
            : target === "npm"
              ? `${name}@${plan.releaseIdentity}`
              : target === "maven-central"
                ? `com.mentraglass:bluetooth-sdk:${plan.releaseIdentity}`
                : `Mentra-Community/mentra-bluetooth-sdk-ios@${plan.releaseIdentity}`
      results.publications[name][target] = publication(coordinate)
    }
  }
  const manifest = finalizeReleaseManifest({plan, results, completedAt: "2026-09-21T10:00:00.000Z"})
  assert.equal(manifest.native.buildNumber, plan.native.buildNumber)
  assert.equal(manifest.native.androidBuildNumber, 310000213)
  // The manifest round-trips through finalize, as the release page requires.
  assert.deepEqual(finalizeReleaseManifest({plan, results: manifest, completedAt: manifest.completedAt}), manifest)
  results.publications.mentraos["google-play"] = publication(`com.mentra.mentra:${plan.native.buildNumber}:beta`)
  assert.throws(
    () => finalizeReleaseManifest({plan, results, completedAt: "2026-09-21T10:00:00.000Z"}),
    /coordinate must be com\.mentra\.mentra:310000213:beta/,
  )
})

test("the Android version code is the family number or a Play-valid code above it", () => {
  const plan = {native: {buildNumber: 302010043}}
  assert.equal(androidBuildNumberOf(plan, {}), 302010043)
  assert.equal(androidBuildNumberOf(plan, {native: {buildNumber: 302010043}}), 302010043)
  assert.equal(androidBuildNumberOf(plan, {native: {androidBuildNumber: 302010043}}), 302010043)
  assert.equal(androidBuildNumberOf(plan, {native: {androidBuildNumber: 310000224}}), 310000224)
  assert.equal(androidBuildNumberOf(plan, {native: {androidBuildNumber: 2_100_000_000}}), 2_100_000_000)
  for (const invalid of [null, "310000224", 310000224.5, 302010042, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => androidBuildNumberOf(plan, {native: {androidBuildNumber: invalid}}), /below the family/)
  }
  assert.throws(() => androidBuildNumberOf(plan, {native: {androidBuildNumber: 2_100_000_001}}), /exceeds 2100000000/)
})

test("plans freeze their Play destination and archived Internal App Sharing betas still validate", () => {
  const family = loadReleaseFamily({rootDir: repositoryRoot})
  const plan = createReleasePlan({
    family,
    channel: "beta",
    sequence: 58,
    sourceCommit: "a".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 58),
  })
  assert.equal(plan.native.playTrack, "beta")
  assert.deepEqual(expectedPlayTracks(plan), ["beta"])
  const dev = createReleasePlan({
    family,
    channel: "dev",
    sequence: 1,
    sourceCommit: "a".repeat(40),
    nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 1),
    uploadGooglePlay: false,
  })
  assert.equal(dev.native.playTrack, "internal")
  assert.throws(
    () =>
      createReleasePlan({
        family,
        channel: "beta",
        sequence: 1,
        sourceCommit: "a".repeat(40),
        nativeBuildNumber: familyBuildNumber(family.familyBaseVersion, 1),
        playTrack: "Open Testing",
      }),
    /Invalid Google Play track/,
  )
  const legacy = {
    ...plan,
    native: {marketingVersion: plan.native.marketingVersion, buildNumber: plan.native.buildNumber},
  }
  assert.deepEqual(expectedPlayTracks(legacy), ["beta", "internal-app-sharing"])
  const publication = (coordinate) => ({
    status: "published",
    coordinate,
    url: `https://artifacts.example.com/${encodeURIComponent(coordinate)}`,
    sha256: "b".repeat(64),
    provenanceUrl: "https://github.com/Mentra-Community/MentraOS/attestations/123",
  })
  const resultsFor = (basePlan, playCoordinate) => {
    const results = {
      releaseSetId: basePlan.releaseSetId,
      publications: {},
      otaManifest: publication(basePlan.artifactNames.otaManifest),
      artifacts: ["asgSelection", "otaBundle", "androidApp", "androidStoreApp", "iosApp", "enginePackage"].map((key) =>
        publication(basePlan.artifactNames[key]),
      ),
      cloud: cloudRecordForPlan(basePlan),
      runtimeImage: runtimeImageRecordForPlan(basePlan),
    }
    for (const [name, member] of Object.entries(basePlan.members)) {
      results.publications[name] = {}
      for (const target of member.publishTargets) {
        results.publications[name][target] = publication(
          target === "google-play"
            ? playCoordinate
            : target === "app-store-connect"
              ? `com.mentra.mentra:${basePlan.native.marketingVersion}:${basePlan.native.buildNumber}:Mentra Staging`
              : target === "npm"
                ? `${name}@${basePlan.releaseIdentity}`
                : target === "maven-central"
                  ? `com.mentraglass:bluetooth-sdk:${basePlan.releaseIdentity}`
                  : `Mentra-Community/mentra-bluetooth-sdk-ios@${basePlan.releaseIdentity}`,
        )
      }
    }
    return results
  }
  const archived = resultsFor(legacy, `com.mentra.mentra:${legacy.native.buildNumber}:internal-app-sharing`)
  const manifest = finalizeReleaseManifest({plan: legacy, results: archived, completedAt: "2026-09-14T10:00:00.000Z"})
  assert.equal(
    manifest.publications.mentraos["google-play"].coordinate,
    `com.mentra.mentra:${legacy.native.buildNumber}:internal-app-sharing`,
  )
  assert.deepEqual(
    finalizeReleaseManifest({plan: legacy, results: manifest, completedAt: manifest.completedAt}),
    manifest,
  )
  // A frozen plan accepts only its own destination.
  assert.throws(
    () =>
      finalizeReleaseManifest({
        plan,
        results: resultsFor(plan, `com.mentra.mentra:${plan.native.buildNumber}:internal-app-sharing`),
        completedAt: "2026-09-21T10:00:00.000Z",
      }),
    /coordinate must be com\.mentra\.mentra:\d+:beta/,
  )
})
