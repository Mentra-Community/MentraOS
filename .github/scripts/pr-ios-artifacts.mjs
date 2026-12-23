import {createHash} from "node:crypto"
import {execFileSync} from "node:child_process"
import {readFile, stat, writeFile} from "node:fs/promises"
import path from "node:path"
import {fileURLToPath} from "node:url"
import {PR_BUILD_REPOSITORIES} from "./pr-android-artifacts.mjs"
import {packagingFingerprint, prApp, recordedPrApp} from "./pr-mobile-build.mjs"
import {artifactUrl} from "./release-artifact-storage.mjs"
import {iosInstallationFiles} from "./pr-ios-artifacts-install.mjs"

/** `app` is a key of PR_APPS (pr-mobile-build.mjs). */
export function iosReceiptName(pr, sha, runId, attempt, app = "mentra") {
  if (
    !Number.isSafeInteger(pr) ||
    pr <= 0 ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !Number.isSafeInteger(runId) ||
    runId <= 0 ||
    !Number.isSafeInteger(attempt) ||
    attempt <= 0
  )
    throw new Error("Invalid iOS publication coordinates")
  return `${prApp(app).prefix}-ios-pr-${pr}-${sha}-${runId}-${attempt}.json`
}

/** A receipt with `reusedFrom` republishes that earlier head's unchanged publication for this head. */
export function validateIosReceipt(receipt, {pr, sha, runId, attempt, app = "mentra"}) {
  const {prefix} = prApp(app)
  iosReceiptName(pr, sha, runId, attempt, app)
  const source = receipt.reusedFrom
  const keys = Object.keys(source ?? {}).filter((key) => key !== "buildAttempt").sort().join()
  if (
    source !== undefined &&
    (keys !== "headSha,runAttempt,runId" ||
      source.headSha === sha ||
      receipt.buildAttempt !== undefined ||
      receipt.app?.headSha !== source.headSha ||
      !PR_BUILD_REPOSITORIES.some(
        (repository) =>
          receipt.app.otaManifestUrl === artifactUrl(repository, "pr-builds", `ota-pr-${pr}-${source.headSha}.json`),
      ))
  )
    throw new Error("Invalid reused iOS publication")
  if (
    ![1, 2].includes(receipt.schemaVersion) ||
    receipt.pr !== pr ||
    receipt.headSha !== sha ||
    receipt.runId !== runId ||
    receipt.runAttempt !== attempt ||
    !/^[a-f0-9]{40}$/.test(receipt.buildSha) ||
    (receipt.buildAttempt ?? receipt.runAttempt) > attempt
  )
    throw new Error("iOS receipt belongs to a different revision or workflow attempt")
  if (receipt.app?.macPackageVersion === 2) {
    // The installer of the app the receipt records: the dev app's or the Mentra App's.
    const macInstaller = recordedPrApp(app, receipt.app.bundleId)?.macInstaller
    const installer = receipt.macInstaller
    if (
      !macInstaller ||
      receipt.app.macInstaller !== macInstaller.name ||
      installer?.bundleId !== macInstaller.bundleId ||
      installer.teamId !== "T5XXXL6N36" ||
      installer.notarizationStatus !== "Accepted" ||
      installer.stapled !== true ||
      !/^[a-f0-9-]{36}$/i.test(installer.notarizationId || "")
    )
      throw new Error("Mac package is missing verified installer notarization")
  }
  const sourceName = source
    ? iosReceiptName(pr, source.headSha, source.runId, source.buildAttempt ?? source.runAttempt, app)
    : iosReceiptName(pr, sha, runId, receipt.buildAttempt ?? receipt.runAttempt, app)
  const suffix = sourceName.slice(`${prefix}-ios-`.length, -".json".length)
  const kinds =
    receipt.schemaVersion === 2
      ? [
          ["iphone", "ipa"],
          ["mac", "zip"],
          ["manifest", "plist"],
          ["install", "html"],
        ]
      : [
          ["iphone", "ipa"],
          ["mac", "zip"],
        ]
  if (
    Object.keys(receipt.artifacts || {})
      .sort()
      .join(",") !==
    kinds
      .map(([kind]) => kind)
      .sort()
      .join(",")
  )
    throw new Error("Invalid iOS artifact set")
  for (const [kind, ext] of kinds) {
    const asset = receipt.artifacts?.[kind]
    if (
      asset?.name !== `${prefix}-ios-${kind}-${suffix}.${ext}` ||
      !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0
    )
      throw new Error(`Invalid iOS ${kind} artifact`)
  }
  return receipt.artifacts
}

export async function publishIosArtifacts(directory, env = process.env, {exec = execFileSync} = {}) {
  const coordinates = {
    pr: Number(env.PR_NUMBER),
    sha: env.PR_HEAD_SHA,
    runId: Number(env.SOURCE_RUN_ID),
    attempt: Number(env.SOURCE_RUN_ATTEMPT),
    app: env.MENTRA_PR_APP || "mentra",
  }
  let receiptName = iosReceiptName(coordinates.pr, coordinates.sha, coordinates.runId, coordinates.attempt, coordinates.app)
  const receipt = JSON.parse(await readFile(path.join(directory, receiptName), "utf8"))
  const assets = validateIosReceipt(receipt, coordinates)
  const repository = env.GITHUB_REPOSITORY
  const releaseId = exec("gh", ["api", `repos/${repository}/releases/tags/pr-builds`, "--jq", ".id"], {
    encoding: "utf8",
  }).trim()
  for (const asset of Object.values(assets)) {
    const file = path.join(directory, asset.name)
    if (
      (await stat(file)).size !== asset.size ||
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex") !== asset.sha256
    )
      throw new Error(`Handoff bytes do not match receipt: ${asset.name}`)
  }
  // The IPA and the Mac ZIP as the Mac handed them off (PR_IOS_HANDOFF, <bucket>/<prefix>): copied
  // from there within R2 rather than uploaded again from this runner.
  const handoff = new Map(
    env.PR_IOS_HANDOFF ? [assets.iphone, assets.mac].map(({name}) => [name, `${env.PR_IOS_HANDOFF}/${name}`]) : [],
  )
  // A failed-jobs rerun republishes the original build bytes, but gets a new
  // receipt for this publication attempt so the notifier cannot pick an old run.
  receipt.buildAttempt = coordinates.attempt
  receipt.runAttempt = Number(env.GITHUB_RUN_ATTEMPT)
  receiptName = iosReceiptName(coordinates.pr, coordinates.sha, coordinates.runId, receipt.runAttempt, coordinates.app)
  for (const [kind, {name, content}] of Object.entries(iosInstallationFiles(receipt, repository, undefined, coordinates.app))) {
    await writeFile(path.join(directory, name), content)
    assets[kind] = {name, size: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex")}
  }
  receipt.schemaVersion = 2
  receipt.packagingFingerprint = packagingFingerprint("ios")
  validateIosReceipt(receipt, {...coordinates, attempt: receipt.runAttempt})
  await writeFile(path.join(directory, receiptName), JSON.stringify(receipt, null, 2) + "\n")
  // The existing publisher verifies uploaded bytes and recovers ambiguous uploads.
  // Commit the receipt last, after the IPA, ZIP, install manifest and page are verified.
  for (const name of [...Object.values(assets).map((asset) => asset.name), receiptName]) {
    exec(
      process.execPath,
      [
        fileURLToPath(new URL("./publish-immutable-release-asset.mjs", import.meta.url)),
        "--file",
        path.join(directory, name),
        "--name",
        name,
        "--release-id",
        releaseId,
        "--repository",
        repository,
        ...(name === assets.iphone.name && receipt.app.mobileFingerprint
          ? ["--fingerprint", receipt.app.mobileFingerprint]
          : []),
        ...(handoff.has(name) ? ["--copy-from", handoff.get(name)] : []),
      ],
      {stdio: "inherit", env},
    )
    console.log(artifactUrl(repository, "pr-builds", name))
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await publishIosArtifacts(path.resolve(process.argv[2] || "pr-ios-output"))
