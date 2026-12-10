#!/usr/bin/env node
import {createHash} from "node:crypto"
import {readFileSync, statSync, writeFileSync} from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"

import {prepareDownloads} from "./coordinated-install-downloads.mjs"
import {artifactUrl} from "./release-artifact-storage.mjs"
import {appIdOf, serializeReleaseRecord} from "./release-family.mjs"
import {validateMentraosTestflightDistribution} from "./mentraos-testflight-distribution.mjs"

const STATUSES = new Set(["built", "published", "reused"])
// Google Play's outcome, recorded apart from the CDN's: held while the
// repository variable PLAY_HOLD_REVIEW holds uploads (release-android.yml),
// failed when Play didn't take it. Neither unpublishes the CDN downloads.
export const PLAY_STATUSES = new Set([...STATUSES, "held", "failed"])

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"))
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function requireHttps(value, label) {
  const url = new URL(value)
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(`${label} must be credential-free HTTPS without a fragment`)
  }
  return url.toString()
}

function validatePlan(plan) {
  const app = plan.members?.mentraos
  if (plan.releaseSetId !== `mentra-${plan.releaseIdentity}` || app?.version !== plan.releaseIdentity) {
    throw new Error("Release plan does not contain the coordinated MentraOS product")
  }
  if (!Number.isSafeInteger(plan.native?.buildNumber) || plan.native.marketingVersion !== plan.familyBaseVersion) {
    throw new Error("Release plan has invalid native version metadata")
  }
}

function publication({status, coordinate, url, provenanceUrl, file, statuses = STATUSES}) {
  if (!statuses.has(status)) throw new Error(`Unsupported mobile publication status ${JSON.stringify(status)}`)
  return {
    status,
    coordinate,
    url: requireHttps(url, `${coordinate} URL`),
    provenanceUrl: requireHttps(provenanceUrl, `${coordinate} provenance URL`),
    sha256: sha256File(file),
    size: statSync(file).size,
  }
}

// Internal App Sharing serves one Play-signed artifact per upload with no
// track floor. Its download URL is the publication; the digest and
// certificate fingerprint Play reports describe the artifact Play generated
// from the AAB, so they travel with the publication as Play's evidence next to
// the built AAB's own digest.
function internalSharingPublication({playTrack, playStatus, internalSharing}) {
  if (playTrack !== "internal-app-sharing") {
    if (internalSharing) throw new Error(`Internal App Sharing evidence does not belong to the ${playTrack} track`)
    return {url: "https://play.google.com/console/"}
  }
  if (!["published", "reused"].includes(playStatus)) return {url: "https://play.google.com/console/"}
  if (!/^https:\/\//.test(internalSharing?.downloadUrl || "")) {
    throw new Error("Internal App Sharing evidence has no HTTPS download URL")
  }
  return {
    url: internalSharing.downloadUrl,
    playArtifact: {
      sha256: typeof internalSharing.sha256 === "string" ? internalSharing.sha256 : "",
      certificateFingerprint:
        typeof internalSharing.certificateFingerprint === "string" ? internalSharing.certificateFingerprint : "",
    },
  }
}

export function createAndroidRecord({
  plan,
  apk,
  apkUrl,
  aab,
  aabUrl,
  playTrack,
  storeStatus,
  // Google Play's outcome; the CDN's (storeStatus) when not given.
  playStatus = storeStatus,
  provenanceUrl,
  internalSharing,
  androidBuildNumber = plan.native?.buildNumber,
}) {
  validatePlan(plan)
  // A testing track above the family window lends the Android build its floor
  // plus one (resolve-android-version-code.mjs); the code is never below the
  // family number.
  if (!Number.isSafeInteger(androidBuildNumber) || androidBuildNumber < plan.native.buildNumber) {
    throw new Error(
      `Android build number ${androidBuildNumber} is below the family build number ${plan.native.buildNumber}`,
    )
  }
  const uploadGooglePlay = plan.native.googlePlayUpload !== false
  if (!uploadGooglePlay && plan.channel !== "dev") throw new Error("Only dev may skip Google Play publication")
  if (uploadGooglePlay && !playTrack) throw new Error("Google Play track is required")
  if (uploadGooglePlay && playStatus === "none") {
    throw new Error("The plan uploads to Google Play: its outcome is required")
  }
  const {url, playArtifact} = uploadGooglePlay
    ? internalSharingPublication({playTrack, playStatus, internalSharing})
    : {}
  return {
    schemaVersion: 1,
    releaseSetId: plan.releaseSetId,
    native: {androidBuildNumber},
    publications: {
      mentraos: uploadGooglePlay
        ? {
            "google-play": {
              ...publication({
                status: playStatus,
                statuses: PLAY_STATUSES,
                coordinate: `${appIdOf(plan)}:${androidBuildNumber}:${playTrack}`,
                url,
                provenanceUrl,
                file: aab,
              }),
              ...(playArtifact ? {playArtifact} : {}),
            },
          }
        : {},
    },
    artifacts: [
      publication({
        status: storeStatus,
        coordinate: plan.artifactNames.androidApp,
        url: apkUrl,
        provenanceUrl,
        file: apk,
      }),
      publication({
        status: storeStatus,
        coordinate: plan.artifactNames.androidStoreApp,
        url: aabUrl,
        provenanceUrl,
        file: aab,
      }),
    ],
  }
}

export function createIosRecord({
  plan,
  ipa,
  ipaUrl,
  testflightGroup,
  storeStatus,
  provenanceUrl,
  testflight,
  downloads,
  otaUrl,
  repository,
}) {
  validatePlan(plan)
  if (!testflightGroup) throw new Error("TestFlight group is required")
  if (storeStatus !== "built" && (plan.native.testflight || testflight)) {
    validateMentraosTestflightDistribution(plan, testflightGroup, testflight)
  }
  return {
    schemaVersion: 1,
    releaseSetId: plan.releaseSetId,
    publications: {
      mentraos: {
        "app-store-connect": {
          ...publication({
            status: storeStatus,
            coordinate: `${appIdOf(plan)}:${plan.native.marketingVersion}:${plan.native.buildNumber}:${testflightGroup}`,
            url: "https://appstoreconnect.apple.com/apps",
            provenanceUrl,
            file: ipa,
          }),
          ...(testflight ? {testflight} : {}),
        },
      },
    },
    artifacts: [
      ...(downloads
        ? Object.values(prepareDownloads(downloads, plan, repository, otaUrl).artifacts).map((asset) =>
            publication({
              status: storeStatus,
              coordinate: asset.name,
              url: artifactUrl(repository, plan.artifactContainerTag, asset.name),
              provenanceUrl,
              file: path.join(downloads, asset.name),
            }),
          )
        : []),
      publication({
        status: storeStatus,
        coordinate: plan.artifactNames.iosApp,
        url: ipaUrl,
        provenanceUrl,
        file: ipa,
      }),
    ],
  }
}

export function mergeMobileRecords({plan, android, ios}) {
  validatePlan(plan)
  for (const [platform, record] of Object.entries({android, ios})) {
    if (record.releaseSetId !== plan.releaseSetId) throw new Error(`${platform} result belongs to another release set`)
  }
  return {
    schemaVersion: 1,
    releaseSetId: plan.releaseSetId,
    // Android's code; each platform's earlier release when its app is reused (release-compile.mjs reuse-app).
    ...(android.native || ios.native ? {native: {...android.native, ...ios.native}} : {}),
    publications: {
      mentraos: {...android.publications.mentraos, ...ios.publications.mentraos},
    },
    artifacts: [...android.artifacts, ...ios.artifacts],
  }
}

function parseArgs(args) {
  const values = {}
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index]
    const value = args[index + 1]
    if (!option?.startsWith("--") || value === undefined) throw new Error("Expected --name value pairs")
    values[option.slice(2)] = value
  }
  return values
}

function main() {
  const command = process.argv[2]
  const args = parseArgs(process.argv.slice(3))
  const plan = readJson(path.resolve(args.plan))
  let record
  if (command === "create-android") {
    record = createAndroidRecord({
      plan,
      apk: path.resolve(args.apk),
      apkUrl: args["apk-url"],
      aab: path.resolve(args.aab),
      aabUrl: args["aab-url"],
      playTrack: args["play-track"],
      storeStatus: args.status,
      ...(args["play-status"] ? {playStatus: args["play-status"]} : {}),
      provenanceUrl: args["provenance-url"],
      internalSharing: args["internal-sharing"] ? readJson(path.resolve(args["internal-sharing"])) : undefined,
      ...(args["android-build-number"] ? {androidBuildNumber: Number(args["android-build-number"])} : {}),
    })
  } else if (command === "create-ios") {
    record = createIosRecord({
      plan,
      downloads: args.downloads || undefined,
      otaUrl: process.env.COORDINATED_OTA_URL,
      repository: process.env.GITHUB_REPOSITORY,
      ipa: path.resolve(args.ipa),
      ipaUrl: args["ipa-url"],
      testflightGroup: args["testflight-group"],
      testflight: args["distribution-status"]
        ? {
            group: args["testflight-group"],
            audience: args.audience,
            status: args["distribution-status"],
            buildId: args["build-id"],
            installUrl: args["install-url"],
            reviewState: args["review-state"] || "",
            skipReason: args["skip-reason"] || "",
          }
        : undefined,
      storeStatus: args.status,
      provenanceUrl: args["provenance-url"],
    })
  } else if (command === "merge") {
    record = mergeMobileRecords({plan, android: readJson(args.android), ios: readJson(args.ios)})
  } else {
    throw new Error(`Unknown command ${JSON.stringify(command)}`)
  }
  writeFileSync(args.output, serializeReleaseRecord(record))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
