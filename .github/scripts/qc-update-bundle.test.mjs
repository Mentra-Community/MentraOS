import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import {mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"

import {qcManifest, writeBundle} from "./qc-update-bundle.mjs"

const sha = bytes => createHash("sha256").update(bytes).digest("hex")
const bes = Buffer.from("bes image")
const patch = Buffer.from("system patch")
const live2 = {
  product: "mentra-live-2",
  bes_firmware: {version: "3.6.0.667", url: "https://cdn/bes.bin", sha256: sha(bes)},
  sw5100_patches: [
    {start_firmware: "306000661", end_firmware: "306000669", url: "https://cdn/p.zip", sha256: sha(patch), size: patch.length},
  ],
}
const bytes = new Map([
  [sha(bes), bes],
  [sha(patch), patch],
])

test("QC's manifest names the pinned BES and system patches alone", () => {
  assert.deepEqual(qcManifest({...live2, sw5100_full_ota: {end_firmware: "306000669"}}), live2)
  assert.throws(() => qcManifest({...live2, bes_firmware: {version: "3.6.0.667", url: "https://cdn/bes.bin"}}), /bes_firmware/)
  assert.throws(() => qcManifest({...live2, sw5100_patches: []}), /sw5100_patches/)
  assert.throws(() => qcManifest({...live2, sw5100_patches: [{...live2.sw5100_patches[0], size: 0}]}), /incomplete/)
  const other = {...live2.sw5100_patches[0], start_firmware: "306000445", end_firmware: "306000670"}
  assert.throws(() => qcManifest({...live2, sw5100_patches: [...live2.sw5100_patches, other]}), /one system/)
})

test("The bundle holds the manifest and each image under its sha256, checked", () => {
  const out = mkdtempSync(join(tmpdir(), "qc-update-"))
  writeBundle(qcManifest(live2), bytes, out)
  assert.deepEqual(JSON.parse(readFileSync(join(out, "qc-update/manifest.json"), "utf8")), live2)
  assert.deepEqual(readFileSync(join(out, "qc-update", sha(bes))), bes)
  assert.deepEqual(readFileSync(join(out, "qc-update", sha(patch))), patch)
  const wrong = new Map([...bytes, [sha(patch), Buffer.from("another patch")]])
  assert.throws(() => writeBundle(qcManifest(live2), wrong, mkdtempSync(join(tmpdir(), "qc-update-"))), /sha256/)
})
