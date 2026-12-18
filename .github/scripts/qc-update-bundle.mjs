#!/usr/bin/env node
// Mentra QC's packaged update: the BES alone, pinned in examples/mentra-live-2-qc/qc-update.json, so that QC updates
// a unit without any network (src/qc/packagedUpdate.ts reads it). It writes `<out>/qc-update/manifest.json`, naming
// only `bes_firmware`, and the image itself as `<out>/qc-update/<sha256>`, once checked against that sha256. Packaging
// adds the folder to the APK's assets (repackage-pr-apk.py for PR builds, release-examples.yml for releases).
//
//   node qc-update-bundle.mjs <qc-update.json> <out>

import {createHash} from "node:crypto"
import {mkdirSync, readFileSync, writeFileSync} from "node:fs"
import {join} from "node:path"

export function besOnly(pin) {
  const bes = pin?.bes_firmware
  if (typeof bes?.version !== "string" || typeof bes?.url !== "string" || !/^[a-f0-9]{64}$/.test(bes?.sha256 ?? "")) {
    throw new Error("The pin has no complete bes_firmware (version, url, sha256)")
  }
  return {product: pin.product, bes_firmware: {version: bes.version, url: bes.url, sha256: bes.sha256}}
}

export async function writeBundle(manifest, image, out) {
  const sha256 = createHash("sha256").update(image).digest("hex")
  if (sha256 !== manifest.bes_firmware.sha256) {
    throw new Error(`The BES image's sha256 is ${sha256}, not the pin's ${manifest.bes_firmware.sha256}`)
  }
  const dir = join(out, "qc-update")
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(dir, sha256), image)
}

async function main() {
  const [pinPath, out] = process.argv.slice(2)
  if (!pinPath || !out) throw new Error("Usage: qc-update-bundle.mjs <qc-update.json> <out>")
  const manifest = besOnly(JSON.parse(readFileSync(pinPath, "utf8")))
  const response = await fetch(manifest.bes_firmware.url)
  if (!response.ok) throw new Error(`${manifest.bes_firmware.url}: HTTP ${response.status}`)
  const image = Buffer.from(await response.arrayBuffer())
  await writeBundle(manifest, image, out)
  console.log(`Packaged BES ${manifest.bes_firmware.version} (${image.length} bytes) for Mentra QC`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error.message)
    process.exit(1)
  })
}
