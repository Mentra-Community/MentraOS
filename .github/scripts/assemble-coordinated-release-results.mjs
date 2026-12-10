#!/usr/bin/env node
import {createHash} from "node:crypto"
import {readFileSync, statSync, writeFileSync} from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"

import {validateCloudV2DeploymentRecord} from "./coordinated-cloud-v2-records.mjs"
import {validateProductionOtaArtifacts} from "./production-ota-assets.mjs"
import {validateRuntimeImageRecord} from "./coordinated-runtime-image-records.mjs"
import {serializeReleaseRecord} from "./release-family.mjs"
import {createEnginePackageArtifact, mergeReleaseResultRecords} from "./release-result-records.mjs"

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"))
}

function provenanceUrl(ota) {
  return `https://github.com/${ota.workflow.repository}/actions/runs/${ota.workflow.runId}`
}

function verifyAsgSelection(plan, ota, selectionFile) {
  if (
    ota.releaseIdentity !== plan.releaseIdentity ||
    ota.sourceCommit !== plan.sourceCommit ||
    ota.selection?.asset !== plan.artifactNames.asgSelection
  ) {
    throw new Error("OTA result does not match the release plan")
  }
  const bytes = readFileSync(selectionFile)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  if (sha256 !== ota.selection.sha256 || statSync(selectionFile).size !== ota.selection.size) {
    throw new Error("ASG selection file differs from the OTA result")
  }
  const selection = JSON.parse(bytes)
  if (
    selection.releaseSetId !== plan.releaseSetId ||
    selection.releaseIdentity !== plan.releaseIdentity ||
    selection.sourceCommit !== plan.sourceCommit ||
    selection.fingerprint !== ota.asg.fingerprint ||
    selection.versionCode !== ota.asg.versionCode ||
    selection.versionName !== ota.asg.versionName ||
    selection.apk?.asset !== ota.asg.artifact.asset ||
    selection.apk?.sha256 !== ota.asg.artifact.sha256
  ) {
    throw new Error("ASG selection does not describe the OTA result")
  }
  return {sha256, size: bytes.length}
}

export function assembleCoordinatedReleaseResults({
  plan,
  ota,
  npmRecords,
  native,
  mobile,
  cloud,
  runtimeImage,
  asgSelectionFile,
  enginePackage,
  releaseAssetBaseUrl,
}) {
  if (plan.releaseSetId !== `mentra-${plan.releaseIdentity}` || ota.releaseSetId !== plan.releaseSetId) {
    throw new Error("Release plan and OTA result do not identify the same release set")
  }
  const merged = mergeReleaseResultRecords({plan, records: [...npmRecords, native, mobile]})
  const enginePackageArtifacts = enginePackage
    ? [
        createEnginePackageArtifact({
          plan,
          publications: merged.publications,
          packageFile: enginePackage,
          assetBaseUrl: releaseAssetBaseUrl,
        }),
      ]
    : []
  // The Android code, and the earlier release an app is reused from (release-compile.mjs reuse-app).
  const nativeBuild = mobile.native && Object.keys(mobile.native).length ? {native: mobile.native} : {}
  // A production release builds no ASG client or runtime image: its OTA
  // result (production-ota-assets.mjs) is the promoted beta's manifest, the
  // copies of it and its bundle in this release's container, and the
  // promotion provenance.
  if (plan.channel === "production") {
    return {
      schemaVersion: 1,
      releaseSetId: plan.releaseSetId,
      ...nativeBuild,
      publications: merged.publications,
      otaManifest: ota.otaManifest,
      artifacts: [
        ...merged.artifacts,
        ...validateProductionOtaArtifacts(plan, ota.artifacts),
        ...enginePackageArtifacts,
      ],
      cloud: validateCloudV2DeploymentRecord({plan, record: cloud, allowValidated: true}),
      promotion: ota.promotion,
    }
  }
  const selection = verifyAsgSelection(plan, ota, asgSelectionFile)
  const verifiedCloud = validateCloudV2DeploymentRecord({plan, record: cloud, allowValidated: true})
  const verifiedRuntimeImage = validateRuntimeImageRecord({
    plan,
    record: runtimeImage,
    allowValidated: true,
  })
  const otaProvenanceUrl = provenanceUrl(ota)
  const artifacts = [
    ...merged.artifacts,
    // Beta releases publish a portable OTA bundle; dev releases do not.
    ...(ota.bundle
      ? [
          {
            status: ota.bundle.status,
            coordinate: ota.bundle.asset,
            url: ota.bundle.url,
            sha256: ota.bundle.sha256,
            size: ota.bundle.size,
            provenanceUrl: otaProvenanceUrl,
          },
        ]
      : []),
    {
      status: ota.asg.reused ? "reused" : ota.manifest.status,
      coordinate: ota.asg.artifact.asset,
      url: ota.asg.artifact.url,
      sha256: ota.asg.artifact.sha256,
      size: ota.asg.artifact.size,
      signingCertificateSha256: ota.asg.artifact.signingCertificateSha256,
      provenanceUrl: otaProvenanceUrl,
    },
    {
      status: ota.selection.status,
      coordinate: ota.selection.asset,
      url: ota.selection.url,
      sha256: selection.sha256,
      size: selection.size,
      provenanceUrl: otaProvenanceUrl,
    },
    ...enginePackageArtifacts,
  ]
  return {
    schemaVersion: 1,
    releaseSetId: plan.releaseSetId,
    ...nativeBuild,
    publications: merged.publications,
    otaManifest: {
      status: ota.manifest.status,
      coordinate: ota.manifest.asset,
      url: ota.manifest.url,
      sha256: ota.manifest.sha256,
      size: ota.manifest.size,
      provenanceUrl: otaProvenanceUrl,
    },
    artifacts,
    cloud: verifiedCloud,
    runtimeImage: verifiedRuntimeImage,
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
  const args = parseArgs(process.argv.slice(2))
  const result = assembleCoordinatedReleaseResults({
    plan: readJson(path.resolve(args.plan)),
    ota: readJson(path.resolve(args.ota)),
    npmRecords: [readJson(path.resolve(args.npm))],
    native: readJson(path.resolve(args.native)),
    mobile: readJson(path.resolve(args.mobile)),
    cloud: readJson(path.resolve(args.cloud)),
    // Production builds neither (see above).
    runtimeImage: args["runtime-image"] && readJson(path.resolve(args["runtime-image"])),
    asgSelectionFile: args["asg-selection"] && path.resolve(args["asg-selection"]),
    enginePackage: args["engine-package"] ? path.resolve(args["engine-package"]) : undefined,
    releaseAssetBaseUrl: args["release-asset-base-url"],
  })
  writeFileSync(args.output, serializeReleaseRecord(result))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
