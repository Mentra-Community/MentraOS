import assert from "node:assert/strict"
import {createHash} from "node:crypto"
import {mkdtempSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"

import {besOnly, writeBundle} from "./qc-update-bundle.mjs"

const image = Buffer.from("bes image")
const sha256 = createHash("sha256").update(image).digest("hex")
const live2 = {product: "mentra-live-2", bes_firmware: {version: "3.6.0.581", url: "https://cdn/bes.bin", sha256}}

test("QC's manifest names the pinned BES alone", () => {
  assert.deepEqual(besOnly({...live2, sw5100_full_ota: {end_firmware: "306000545"}}), live2)
  assert.throws(() => besOnly({...live2, bes_firmware: {version: "3.6.0.581", url: "https://cdn/bes.bin"}}))
})

test("The bundle holds the manifest and the image under its sha256, checked", async () => {
  const out = mkdtempSync(join(tmpdir(), "qc-update-"))
  await writeBundle(besOnly(live2), image, out)
  assert.equal(JSON.parse(readFileSync(join(out, "qc-update/manifest.json"), "utf8")).bes_firmware.sha256, sha256)
  assert.deepEqual(readFileSync(join(out, "qc-update", sha256)), image)
  await assert.rejects(writeBundle(besOnly(live2), Buffer.from("another image"), out), /sha256/)
})
