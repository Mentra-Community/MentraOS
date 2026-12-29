import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import test from "node:test"

import {channelRecords, latestChannelOtaPin, recordPin} from "./ota-channel-pin.mjs"

const manifest = (identity) =>
  `https://artifactscdn.mentraglass.com/Mentra-Community/MentraOS/releases/mentra-builds-v3.6.0/mentra-live-ota-${identity}.json`
const record = (identity, extra = {}) => ({
  releaseIdentity: identity,
  channel: identity.includes("-beta.") ? "beta" : "dev",
  completedAt: "2026-12-09T11:01:38Z",
  otaManifest: {url: manifest(identity), sha256: "a".repeat(64)},
  ...extra,
})

// A family container holding these records, as the public index and the CDN serve them.
function store(records, {badDigest = false} = {}) {
  const bodies = new Map(records.map((r) => [`mentra-release-${r.releaseIdentity}.json`, JSON.stringify(r)]))
  const assets = [...bodies].map(([name, body]) => ({
    name,
    digest: `sha256:${badDigest ? "0".repeat(64) : createHash("sha256").update(body).digest("hex")}`,
  }))
  assets.push({name: "mentra-live-ota-3.6.0-dev.1813.json"}, {name: "mentra-release-plan-3.6.0-dev.1813.json"})
  const reads = []
  return {
    reads,
    readIndex: async (repository, tag) => {
      assert.equal(repository, "Mentra-Community/MentraOS")
      assert.equal(tag, "mentra-builds-v3.6.0")
      return {assets}
    },
    fetchImpl: async (url) => {
      const name = url.split("/").pop()
      reads.push(name)
      const body = bodies.get(name)
      return body ? new Response(body) : new Response("", {status: 404})
    },
  }
}

test("pins the newest finalized dev release's OTA manifest", async () => {
  const s = store([record("3.6.0-dev.1806"), record("3.6.0-dev.1813"), record("3.6.0-dev.1811"), record("3.6.0-beta.40")])
  const pin = await latestChannelOtaPin({channel: "dev", baseVersion: "3.6.0", ...s})
  assert.deepEqual(pin, {releaseIdentity: "3.6.0-dev.1813", url: manifest("3.6.0-dev.1813"), sha256: "a".repeat(64)})
  assert.deepEqual(s.reads, ["mentra-release-3.6.0-dev.1813.json"])
})

test("orders by sequence, not by name", () => {
  const assets = ["mentra-release-3.6.0-dev.99.json", "mentra-release-3.6.0-dev.1000.json", "mentra-release-3.6.1-dev.5.json"]
  assert.deepEqual(channelRecords(assets.map((name) => ({name})), "3.6.0", "dev").map((r) => r.sequence), [1000, 99])
})

test("skips a newest release that finalize has not completed", async () => {
  const s = store([record("3.6.0-dev.1811"), record("3.6.0-dev.1813", {completedAt: null})])
  const pin = await latestChannelOtaPin({channel: "dev", baseVersion: "3.6.0", ...s})
  assert.equal(pin.releaseIdentity, "3.6.0-dev.1811")
})

test("picks beta releases for the beta channel", async () => {
  const s = store([record("3.6.0-dev.1813"), record("3.6.0-beta.40")])
  assert.equal((await latestChannelOtaPin({channel: "beta", baseVersion: "3.6.0", ...s})).releaseIdentity, "3.6.0-beta.40")
})

test("fails closed", async () => {
  await assert.rejects(latestChannelOtaPin({channel: "production", baseVersion: "3.6.0", ...store([])}), /dev or beta/)
  await assert.rejects(latestChannelOtaPin({channel: "dev", baseVersion: "3.6.0", ...store([])}), /no dev release/)
  await assert.rejects(
    latestChannelOtaPin({channel: "dev", baseVersion: "3.6.0", ...store([record("3.6.0-dev.1813")], {badDigest: true})}),
    /index digest/,
  )
  await assert.rejects(
    latestChannelOtaPin({channel: "dev", baseVersion: "3.6.0", ...store([record("3.6.0-dev.1813", {completedAt: null})])}),
    /is finalized/,
  )
  assert.throws(() => recordPin(record("3.6.0-dev.1813", {otaManifest: {url: "http://x/y.json", sha256: "a".repeat(64)}}), "3.6.0-dev.1813", "dev"), /HTTPS/)
  assert.throws(() => recordPin(record("3.6.0-dev.1813"), "3.6.0-dev.1812", "dev"), /describes/)
})
