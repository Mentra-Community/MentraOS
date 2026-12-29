import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import test from "node:test"

import {execFileSync} from "node:child_process"
import {mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {fileURLToPath} from "node:url"

import {extendOtaIndex, otaIndex, resolveModelManifest} from "./ota-index.mjs"

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const json = (value) => Buffer.from(JSON.stringify(value))
const live = json({releaseVersion: "3.6.0-dev.1", mtk_full_ota: {end_firmware: "MentraLive_1"}})
const live2 = json({releaseVersion: "3.6.0-dev.1", product: "mentra-live-2", sw5100_full_ota: {end_firmware: "V1"}})
const url = (name) => `https://cdn.example/${name}`

function store(files) {
  const requests = []
  return {
    requests,
    async fetchImpl(target) {
      requests.push(target)
      const body = files[target]
      return body ? new Response(body) : new Response("", {status: 404})
    },
  }
}

test("an index resolves each model's entry and checks its sha256", async () => {
  const index = json({
    releaseVersion: "3.6.0-dev.1",
    mentra_live: {url: url("live.json"), sha256: sha(live)},
    mentra_live_2: {url: url("live2.json"), sha256: sha(live2)},
  })
  const {fetchImpl} = store({[url("index.json")]: index, [url("live.json")]: live, [url("live2.json")]: live2})
  const one = await resolveModelManifest({url: url("index.json")}, "mentra_live", fetchImpl)
  assert.deepEqual({url: one.url, sha256: one.sha256, end: one.manifest.mtk_full_ota.end_firmware},
    {url: url("live.json"), sha256: sha(live), end: "MentraLive_1"})
  assert.ok(one.bytes.equals(live))
  const two = await resolveModelManifest({bytes: index}, "mentra_live_2", fetchImpl)
  assert.equal(two.manifest.sw5100_full_ota.end_firmware, "V1")

  const tampered = store({[url("live.json")]: json({other: true})})
  await assert.rejects(resolveModelManifest({bytes: index}, "mentra_live", tampered.fetchImpl), /not the index's/)
})

test("a model absent from an index resolves to null", async () => {
  const index = json({releaseVersion: "3.6.0-dev.1", mentra_live: {url: url("live.json"), sha256: sha(live)}})
  const {fetchImpl, requests} = store({})
  assert.equal(await resolveModelManifest({bytes: index}, "mentra_live_2", fetchImpl), null)
  assert.deepEqual(requests, [])
  await assert.rejects(resolveModelManifest({bytes: json({mentra_live: {url: "http://x"}})}, "mentra_live", fetchImpl), /invalid/)
})

test("a release before the index, with its nested mentra_live_2 pointer, is Mentra Live's manifest", async () => {
  const combined = json({...JSON.parse(live), mentra_live_2: {url: url("live2.json"), sha256: sha(live2)}})
  const {fetchImpl, requests} = store({})
  const resolved = await resolveModelManifest({bytes: combined, url: url("pin.json")}, "mentra_live", fetchImpl)
  assert.deepEqual({url: resolved.url, sha256: resolved.sha256}, {url: url("pin.json"), sha256: sha(combined)})
  assert.equal(await resolveModelManifest({bytes: combined}, "mentra_live_2", fetchImpl), null)
  assert.deepEqual(requests, [])
})

test("an index may name either model alone", async () => {
  const index = json(otaIndex("3.6.0-dev.1", [{model: "mentra_live_2", bytes: live2, url: url("l2.json")}]))
  const {fetchImpl} = store({[url("l2.json")]: live2})
  assert.equal(await resolveModelManifest({bytes: index}, "mentra_live", fetchImpl), null)
  assert.equal((await resolveModelManifest({bytes: index}, "mentra_live_2", fetchImpl)).url, url("l2.json"))
})

test("a plain manifest is its own model's, by product", async () => {
  const {fetchImpl, requests} = store({[url("old.json")]: live})
  const old = await resolveModelManifest({url: url("old.json")}, "mentra_live", fetchImpl)
  assert.deepEqual({url: old.url, sha256: old.sha256}, {url: url("old.json"), sha256: sha(live)})
  assert.equal(await resolveModelManifest({bytes: live}, "mentra_live_2", fetchImpl), null)
  assert.equal((await resolveModelManifest({bytes: live2, url: url("l2.json")}, "mentra_live_2", fetchImpl)).url, url("l2.json"))
  assert.equal(await resolveModelManifest({bytes: live2}, "mentra_live", fetchImpl), null)
  assert.deepEqual(requests, [url("old.json")])
})

const version = "3.6.0-dev.1811"
const indexLive = Buffer.from(JSON.stringify({releaseVersion: version, mtk_full_ota: {}}))
const indexLive2 = Buffer.from(JSON.stringify({releaseVersion: version, sw5100_full_ota: {}}))
const cdn = (name) => `https://artifactscdn.mentraglass.com/Mentra-Community/MentraOS/releases/x/${name}`
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")

test("otaIndex names each model's manifest by url and sha256", () => {
  assert.deepEqual(
    otaIndex(version, [
      {model: "mentra_live", bytes: indexLive, url: cdn("mentra-live-ota.json")},
      {model: "mentra_live_2", bytes: indexLive2, url: cdn("mentra-live-2-ota.json")},
    ]),
    {
      releaseVersion: version,
      mentra_live: {url: cdn("mentra-live-ota.json"), sha256: digest(indexLive)},
      mentra_live_2: {url: cdn("mentra-live-2-ota.json"), sha256: digest(indexLive2)},
    },
  )
})

test("a model without firmware is left out; bad entries are refused", () => {
  assert.deepEqual(Object.keys(otaIndex(version, [{model: "mentra_live", bytes: indexLive, url: cdn("a.json")}])), [
    "releaseVersion",
    "mentra_live",
  ])
  const entry = {model: "mentra_live", bytes: indexLive, url: cdn("a.json")}
  assert.throws(() => otaIndex(version, []))
  assert.throws(() => otaIndex("latest", [entry]))
  assert.throws(() => otaIndex(version, [entry, entry]), /Two/)
  assert.throws(() => otaIndex(version, [{...entry, model: "mentra_live_3"}]))
  assert.throws(() => otaIndex(version, [{...entry, url: "http://example.test/a.json"}]))
  assert.throws(() => otaIndex("3.6.0-dev.1812", [entry]), /release/)
})

test("extendOtaIndex adds a model in either order and never changes an entry", async () => {
  const live1 = {model: "mentra_live", bytes: indexLive, url: cdn("l.json")}
  const live2 = {model: "mentra_live_2", bytes: indexLive2, url: cdn("l2.json")}
  const files = store({[cdn("l.json")]: indexLive, [cdn("l2.json")]: indexLive2}).fetchImpl
  const at = (index) => ({url: cdn("i.json"), bytes: index && json(index)})
  const both = otaIndex(version, [live1, live2])
  for (const [first, second] of [[live1, live2], [live2, live1]]) {
    const one = await extendOtaIndex(at(), version, [first], files)
    assert.deepEqual(one, otaIndex(version, [first]))
    assert.deepEqual(await extendOtaIndex(at(one), version, [second], files), both)
    await assert.rejects(extendOtaIndex(at(one), version, [{...first, url: cdn("other.json")}], files), /Two/)
  }
  const moved = store({[cdn("l.json")]: indexLive2}).fetchImpl
  await assert.rejects(extendOtaIndex(at(otaIndex(version, [live1])), version, [live2], moved), /not the index's/)
  const other = store({[cdn("l.json")]: live}).fetchImpl
  await assert.rejects(extendOtaIndex(at(otaIndex("3.6.0-dev.1", [{...live1, bytes: live}])), version, [live2], other), /release/)
  await assert.rejects(extendOtaIndex({url: cdn("i.json"), bytes: live}, version, [live2], files), /not an OTA index/)
})

test("the CLI prints the index", () => {
  const dir = mkdtempSync(join(tmpdir(), "ota-index-"))
  try {
    writeFileSync(join(dir, "live.json"), indexLive)
    writeFileSync(join(dir, "live2.json"), indexLive2)
    const script = fileURLToPath(new URL("ota-index.mjs", import.meta.url))
    const index = JSON.parse(
      execFileSync("node", [script, version, "mentra_live", join(dir, "live.json"), cdn("l.json"),
        "mentra_live_2", join(dir, "live2.json"), cdn("l2.json")]),
    )
    assert.equal(index.mentra_live_2.sha256, digest(indexLive2))
  } finally {
    rmSync(dir, {recursive: true})
  }
})
