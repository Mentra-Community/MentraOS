#!/usr/bin/env node
// The OTA index: the one file a release (mentra-ota-<id>.json) or PR build
// (ota-pr-<n>-<sha>.json) pins, which the apps, the SDKs and the lab embed. It
// names each glasses model's own manifest by url and sha256:
//   {releaseVersion, mentra_live: {url, sha256}, mentra_live_2: {url, sha256}}
// mentra_live is Mentra Live's (build-bluetooth-sdk-ota-manifest.mjs, mtk_*
// keys), mentra_live_2 Mentra Live 2's (the monorepo's
// .github/ci/live2-ota-manifest.mjs, sw5100_* keys). A model without firmware
// in the release is left out. The phone resolves its glasses' entry, checks its
// sha256 and hands the glasses that manifest (mobile/modules/engine/src/
// services/otaManifestUrl.ts modelManifestUrl): glasses never read the index.
// An index holds nothing but those keys. Any other file is a model manifest
// itself (every release before the index, and self-hosted ones): Mentra Live
// 2's carries product "mentra-live-2", any other is Mentra Live's.
//
// Usage: ota-index.mjs [--extend <index.json> <index url>] <releaseVersion> <model> <manifest.json> <url> [...]
//   prints the index. With --extend, the index read from <index url> into
//   <index.json> (absent: none yet) keeps every model it names and gains
//   these: a PR build adds each model's manifest as soon as that model's
//   firmware exists, whichever comes first (.github/ci/publish-pr-ota-model.sh).
import {createHash} from "node:crypto"
import {existsSync, readFileSync} from "node:fs"

export const OTA_MODELS = ["mentra_live", "mentra_live_2"]
const SHA256_PATTERN = /^[0-9a-f]{64}$/

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** The bytes at `url`, which must answer. */
export async function download(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, {signal: AbortSignal.timeout(60_000)})
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

function parse(bytes, where) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"))
  } catch {
    throw new Error(`${where} is not JSON`)
  }
}

/**
 * An index names at least one model and holds nothing else. Releases before the index pinned Mentra Live's manifest
 * with a nested mentra_live_2 pointer: that file, with its firmware keys, is Mentra Live's manifest, not an index.
 */
export function isOtaIndex(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) return false
  const keys = Object.keys(file)
  return keys.some((key) => OTA_MODELS.includes(key)) &&
    keys.every((key) => key === "releaseVersion" || OTA_MODELS.includes(key))
}

/**
 * The manifest `model` (mentra_live or mentra_live_2) takes from a pinned file, given by `url` or, already
 * downloaded, by its `bytes` (and `url` to name it): `{url, sha256, bytes, manifest}` of that manifest's exact
 * bytes, or null when the pin has none for the model. An index entry's bytes must match its sha256.
 */
export async function resolveModelManifest({url, bytes}, model, fetchImpl = fetch) {
  if (!OTA_MODELS.includes(model)) throw new Error(`Unknown glasses model ${model}`)
  const pinned = bytes === undefined ? await download(url, fetchImpl) : Buffer.from(bytes)
  const where = url ?? "The OTA pin"
  const file = parse(pinned, where)
  if (!isOtaIndex(file)) {
    if ((file?.product === "mentra-live-2") !== (model === "mentra_live_2")) return null
    return {url, sha256: sha256(pinned), bytes: pinned, manifest: file}
  }
  const entry = file[model]
  if (entry === undefined) return null
  if (!/^https:\/\//.test(entry?.url ?? "") || !SHA256_PATTERN.test(entry?.sha256 ?? ""))
    throw new Error(`${where} has an invalid ${model} entry`)
  const manifestBytes = await download(entry.url, fetchImpl)
  const digest = sha256(manifestBytes)
  if (digest !== entry.sha256) throw new Error(`${entry.url} has sha256 ${digest}, not the index's ${entry.sha256}`)
  return {url: entry.url, sha256: digest, bytes: manifestBytes, manifest: parse(manifestBytes, entry.url)}
}

function https(value) {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.hash === ""
  } catch {
    return false
  }
}

/** The index of `entries`, [{model, bytes, url}]: each model's manifest bytes and where they are published. */
export function otaIndex(releaseVersion, entries) {
  const check = (ok, message) => {
    if (!ok) throw new Error(message)
  }
  check(
    /^\d+\.\d+\.\d+(?:-(?:dev|beta|dev\.shadow)\.[1-9]\d*)?$/.test(releaseVersion) ||
      /^pr-[1-9]\d*-[0-9a-f]{7,40}$/.test(releaseVersion),
    `Invalid releaseVersion: ${releaseVersion}`,
  )
  const index = {releaseVersion}
  for (const {model, bytes, url} of entries) {
    check(OTA_MODELS.includes(model), `Unknown model ${model}`)
    check(!(model in index), `Two ${model} manifests`)
    check(https(url), `Invalid ${model} manifest url: ${url}`)
    const manifest = parse(bytes, `The ${model} manifest`)
    check(
      manifest?.releaseVersion === releaseVersion,
      `The ${model} manifest is release ${manifest?.releaseVersion}, not ${releaseVersion}`,
    )
    index[model] = {url, sha256: sha256(bytes)}
  }
  check(entries.length > 0, "An index names at least one model's manifest")
  return index
}

/**
 * The index read from `url` (its `bytes`, undefined when there is none yet) with `entries` added. Each model it
 * already names keeps its manifest, whose bytes must still match; naming one again is refused, so an entry never
 * changes once published.
 */
export async function extendOtaIndex({url, bytes}, releaseVersion, entries, fetchImpl = fetch) {
  if (bytes === undefined) return otaIndex(releaseVersion, entries)
  if (!isOtaIndex(parse(bytes, url))) throw new Error(`${url} is not an OTA index`)
  const published = []
  for (const model of OTA_MODELS) {
    const resolved = await resolveModelManifest({url, bytes}, model, fetchImpl)
    if (resolved) published.push({model, bytes: resolved.bytes, url: resolved.url})
  }
  return otaIndex(releaseVersion, [...published, ...entries])
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const extend = args[0] === "--extend" ? args.splice(0, 3).slice(1) : undefined
  const [releaseVersion, ...rest] = args
  if (!releaseVersion || rest.length === 0 || rest.length % 3 !== 0) {
    console.error("Usage: ota-index.mjs [--extend <index.json> <index url>] <releaseVersion> <model> <manifest.json> <url> [...]")
    process.exit(2)
  }
  const entries = []
  for (let i = 0; i < rest.length; i += 3) {
    entries.push({model: rest[i], bytes: readFileSync(rest[i + 1]), url: rest[i + 2]})
  }
  const read = extend && existsSync(extend[0]) ? readFileSync(extend[0]) : undefined
  const index = extend ? await extendOtaIndex({url: extend[1], bytes: read}, releaseVersion, entries)
    : otaIndex(releaseVersion, entries)
  process.stdout.write(`${JSON.stringify(index, null, 2)}\n`)
}
