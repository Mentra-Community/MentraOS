#!/usr/bin/env node
// Mentra QC's packaged update, pinned in examples/mentra-live-2-qc/qc-update.json, so that QC updates a unit without
// any network (src/qc/packagedUpdate.ts reads it): the BES, and the system patch from the factory system to the
// pinned one, in a Mentra Live 2 manifest's own keys (`bes_firmware`, `sw5100_patches`). It writes
// `<out>/qc-update/manifest.json`, naming those alone, and each image as `<out>/qc-update/<sha256>`, once checked
// against that sha256. Packaging adds the folder to the APK's assets (repackage-pr-apk.py for PR builds,
// release-examples.yml for releases).
//
//   node qc-update-bundle.mjs <qc-update.json> <out>

import {createHash} from "node:crypto"
import {mkdirSync, readFileSync, writeFileSync} from "node:fs"
import {join} from "node:path"

const SHA256 = /^[a-f0-9]{64}$/

/** The manifest QC installs from: the pin's BES and system patches, each complete, and nothing else. */
export function qcManifest(pin) {
  const bes = pin?.bes_firmware
  if (typeof bes?.version !== "string" || typeof bes?.url !== "string" || !SHA256.test(bes?.sha256 ?? "")) {
    throw new Error("The pin has no complete bes_firmware (version, url, sha256)")
  }
  const patches = pin?.sw5100_patches
  if (!Array.isArray(patches) || patches.length === 0) throw new Error("The pin has no sw5100_patches")
  const sw5100_patches = patches.map(patch => {
    const {start_firmware, end_firmware, url, sha256, size} = patch ?? {}
    if (
      typeof start_firmware !== "string" ||
      typeof end_firmware !== "string" ||
      typeof url !== "string" ||
      !SHA256.test(sha256 ?? "") ||
      !(size > 0)
    ) {
      throw new Error("A system patch of the pin is incomplete (start_firmware, end_firmware, url, sha256, size)")
    }
    return {start_firmware, end_firmware, url, sha256, size}
  })
  if (new Set(sw5100_patches.map(patch => patch.end_firmware)).size !== 1) {
    throw new Error("The pin's system patches don't all end at one system")
  }
  return {product: pin.product, bes_firmware: {version: bes.version, url: bes.url, sha256: bes.sha256}, sw5100_patches}
}

/** Every image the manifest names: the BES, then each system patch. */
export const images = manifest => [manifest.bes_firmware, ...manifest.sw5100_patches]

/** Writes the manifest and each image, `bytes` by its sha256, once checked against it. */
export function writeBundle(manifest, bytes, out) {
  const dir = join(out, "qc-update")
  mkdirSync(dir, {recursive: true})
  for (const {url, sha256} of images(manifest)) {
    const image = bytes.get(sha256)
    const actual = image && createHash("sha256").update(image).digest("hex")
    if (actual !== sha256) throw new Error(`${url}: its sha256 is ${actual ?? "unknown"}, not the pin's ${sha256}`)
    writeFileSync(join(dir, sha256), image)
  }
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
}

async function main() {
  const [pinPath, out] = process.argv.slice(2)
  if (!pinPath || !out) throw new Error("Usage: qc-update-bundle.mjs <qc-update.json> <out>")
  const manifest = qcManifest(JSON.parse(readFileSync(pinPath, "utf8")))
  const bytes = new Map()
  for (const {url, sha256} of images(manifest)) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
    bytes.set(sha256, Buffer.from(await response.arrayBuffer()))
  }
  writeBundle(manifest, bytes, out)
  const system = manifest.sw5100_patches[0].end_firmware
  const from = manifest.sw5100_patches.map(patch => patch.start_firmware).join(", ")
  console.log(`Packaged BES ${manifest.bes_firmware.version} and system ${system} (patch from ${from}) for Mentra QC`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error.message)
    process.exit(1)
  })
}
