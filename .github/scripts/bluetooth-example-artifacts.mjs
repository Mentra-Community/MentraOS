#!/usr/bin/env node
// The Bluetooth example apps a release publishes, by deterministic name.
//
// The examples workflow uploads them to the release container itself, and the
// release page, the docs and Slack link them by these names, so no separate
// result record is passed between jobs.
//
// The React Native example's registered-device iPhone and Mac downloads, which
// its App Store job exports (release-example-testflight.yml), take its prefix
// and the Mentra App's suffixes (coordinated-install-downloads.mjs).
//
// Mentra QC's APK, which only the monorepo's release builds
// (release-examples.yml), has a name and URL too, for Slack; it is not one of
// the examples the release page lists or MentraOS's examples workflow uploads.
//
//   names  prints each example's file name, one per line
//   urls   writes <key>_name and <key>_url outputs (keys in snake_case), QC's included
import {appendFileSync, readFileSync} from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"

import {artifactUrl} from "./release-artifact-storage.mjs"

const APK = "application/vnd.android.package-archive"

export const EXAMPLE_ARTIFACTS = Object.freeze([
  {key: "reactNative", prefix: "mentra-example-react-native", suffix: ".apk", contentType: APK},
  {key: "android", prefix: "mentra-example-android", suffix: ".apk", contentType: APK},
  {key: "reactNativeElevenLabsAudio", prefix: "mentra-example-rn-elevenlabs-audio", suffix: ".apk", contentType: APK},
  {key: "ios", prefix: "mentra-example-ios", suffix: "-unsigned.ipa", contentType: "application/octet-stream"},
])

export const QC_ARTIFACT = Object.freeze({key: "qc", prefix: "mentra-qc", suffix: ".apk", contentType: APK})

// The Bluetooth SDK's hardware tests, which the monorepo's release builds with the native example
// (release-examples.yml) for the lab, which installs them on its phones; not an example any page lists.
export const SDK_TESTS_ARTIFACT = Object.freeze({key: "sdkTests", prefix: "mentra-sdk-tests-android", suffix: ".apk", contentType: APK})

export function exampleArtifactName(key, releaseIdentity) {
  const artifact = [...EXAMPLE_ARTIFACTS, QC_ARTIFACT, SDK_TESTS_ARTIFACT].find((candidate) => candidate.key === key)
  if (!artifact) throw new Error(`Unknown example artifact ${key}`)
  if (!/^\d+\.\d+\.\d+(?:-(?:dev|beta)\.[1-9]\d*)?$/.test(releaseIdentity || "")) {
    throw new Error(`Invalid release identity ${JSON.stringify(releaseIdentity)}`)
  }
  return `${artifact.prefix}-${releaseIdentity}${artifact.suffix}`
}

// Each example of the release (or each of `artifacts`), with its URL in the release's container.
export function exampleArtifacts(plan, repository, artifacts = EXAMPLE_ARTIFACTS) {
  return artifacts.map(({key}) => {
    const name = exampleArtifactName(key, plan.releaseIdentity)
    return {key, name, url: artifactUrl(repository, plan.artifactContainerTag, name)}
  })
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const args = {}
  for (let index = 0; index < rest.length; index += 2) args[rest[index].replace(/^--/, "")] = rest[index + 1]
  const plan = JSON.parse(readFileSync(path.resolve(args.plan), "utf8"))
  const repository = args.repository || "Mentra-Community/MentraOS"
  if (command === "names") {
    for (const {name} of exampleArtifacts(plan, repository)) console.log(name)
    return
  }
  if (command !== "urls") throw new Error(`Unknown command ${JSON.stringify(command)}`)
  const lines = exampleArtifacts(plan, repository, [...EXAMPLE_ARTIFACTS, QC_ARTIFACT]).flatMap(({key, name, url}) => {
    const id = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    return [`${id}_name=${name}`, `${id}_url=${url}`]
  })
  console.log(lines.join("\n"))
  if (args["github-output"]) appendFileSync(args["github-output"], `${lines.join("\n")}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
