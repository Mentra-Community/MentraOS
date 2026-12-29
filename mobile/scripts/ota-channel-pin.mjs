// The OTA manifest pin of the newest finalized release of a prerelease channel
// in this checkout's family, for a source build that wants that channel's
// firmware (MENTRAOS_OTA_CHANNEL=dev, read by set-build-env.mjs).
//
// Source builds opt into OTA with an explicit, immutable manifest URL
// (EXPO_PUBLIC_ASG_OTA_VERSION_URL; design_docs/platform/releases/
// coordinated-release-system). This finds that URL instead of the developer
// looking it up: the family container's public index (mentra-builds-v<base>)
// lists every release record, mentra-release-<base>-<channel>.<n>.json, and
// the newest one that finalize completed pins its OTA manifest. The build
// embeds that release's own manifest URL, so it keeps naming the exact release
// it took; a newer release needs a new build. Nothing found, or a record that
// does not check out, stops the build: a developer pin fails closed.
import {createHash} from "node:crypto"

import {artifactUrl, readPublicIndex} from "../../.github/scripts/release-artifact-storage.mjs"
import {requirePublicHttpsUrl} from "../../.github/scripts/release-family.mjs"
import {ANDROID_CODE_LEDGER} from "../../.github/scripts/resolve-android-version-code.mjs"

const CHANNELS = new Set(["dev", "beta"])
const SHA256_PATTERN = /^[0-9a-f]{64}$/
// Records read past an unfinished newest release before giving up.
const MAX_RECORDS = 5

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// The release records of one channel in the index, newest first.
export function channelRecords(assets, baseVersion, channel) {
  const pattern = new RegExp(`^mentra-release-(${escape(baseVersion)}-${channel}\\.([1-9]\\d*))\\.json$`)
  return assets
    .map((asset) => {
      const match = pattern.exec(asset.name)
      return match && {name: asset.name, identity: match[1], sequence: Number(match[2]), digest: asset.digest}
    })
    .filter(Boolean)
    .sort((a, b) => b.sequence - a.sequence)
}

// The pin a finalized release record carries, or why it carries none.
export function recordPin(record, identity, channel) {
  if (record?.releaseIdentity !== identity || record.channel !== channel) {
    throw new Error(`The record of ${identity} describes ${record?.releaseIdentity} (${record?.channel})`)
  }
  if (!record.completedAt) return null
  requirePublicHttpsUrl(record.otaManifest?.url, `${identity} OTA manifest URL`)
  if (!SHA256_PATTERN.test(record.otaManifest?.sha256 || "")) throw new Error(`${identity} pins no OTA manifest`)
  return {releaseIdentity: identity, url: record.otaManifest.url, sha256: record.otaManifest.sha256}
}

export async function latestChannelOtaPin({
  channel,
  baseVersion,
  repository = ANDROID_CODE_LEDGER.repository,
  readIndex = readPublicIndex,
  fetchImpl = fetch,
}) {
  if (!CHANNELS.has(channel)) throw new Error(`MENTRAOS_OTA_CHANNEL must be dev or beta, not ${JSON.stringify(channel)}`)
  const container = `mentra-builds-v${baseVersion}`
  const records = channelRecords((await readIndex(repository, container)).assets, baseVersion, channel)
  if (records.length === 0) throw new Error(`${container} has no ${channel} release of ${baseVersion} yet`)
  for (const entry of records.slice(0, MAX_RECORDS)) {
    const url = artifactUrl(repository, container, entry.name)
    const response = await fetchImpl(url, {signal: AbortSignal.timeout(30_000)})
    if (!response.ok) throw new Error(`Reading ${url} failed with HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
    if (entry.digest && entry.digest !== digest) throw new Error(`${url} does not match its index digest`)
    const pin = recordPin(JSON.parse(bytes.toString("utf8")), entry.identity, channel)
    if (pin) return pin
  }
  throw new Error(`None of the newest ${MAX_RECORDS} ${channel} releases of ${baseVersion} is finalized`)
}
