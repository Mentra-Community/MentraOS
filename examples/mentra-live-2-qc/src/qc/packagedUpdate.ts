import {copyFileAssets, CachesDirectoryPath, existsAssets, readFileAssets} from '@dr.pogodin/react-native-fs';
import type {OtaSource} from '@mentra/engine';

/**
 * QC's update, the one `qc-update.json` pins, packaged in its APK by CI (.github/scripts/qc-update-bundle.mjs), so a
 * unit updates with no network on the phone or the glasses: `qc-update/manifest.json`, a Mentra Live 2 manifest that
 * names the BES (`bes_firmware`), the system patch from the factory system (`sw5100_patches`) and the system's full
 * image (`sw5100_full_ota`), and each image as `qc-update/<sha256>`. Engine picks the patch from the unit's system, or
 * else the full image, as it does for the Mentra App, and checks each image's sha256 against the manifest, as it does
 * a download.
 */
const DIR = 'qc-update';

/** The parts of the update a run installs, as the Settings page's switches have them. */
export type UpdateParts = {bes: boolean; system: boolean};

let parts: UpdateParts = {bes: true, system: true};

/** Sets what the next update check offers: a part switched off is left out of the manifest. */
export function setUpdateParts(next: UpdateParts) {
  parts = next;
}

type PackagedManifest = {bes_firmware?: unknown; sw5100_patches?: unknown; sw5100_full_ota?: {end_firmware: string}};

/** The packaged manifest, as CI wrote it. */
export async function packagedManifest(): Promise<PackagedManifest> {
  const path = `${DIR}/manifest.json`;
  if (!(await existsAssets(path))) throw new Error('This build of QC has no packaged update');
  return JSON.parse(await readFileAssets(path, 'utf8'));
}

/** The system the packaged update brings a unit to. */
export async function packagedSystem(): Promise<string> {
  const version = (await packagedManifest()).sw5100_full_ota?.end_firmware;
  if (!version) throw new Error('This build of QC has no packaged update');
  return version;
}

export const packagedUpdate: OtaSource = {
  async manifest(model) {
    if (model !== 'mentra_live_2') throw new Error(`QC has no update for ${model}`);
    const {bes_firmware, sw5100_patches, sw5100_full_ota, ...rest} = await packagedManifest();
    const system = parts.system ? {sw5100_patches, sw5100_full_ota} : {};
    return JSON.stringify({...rest, ...(parts.bes ? {bes_firmware} : {}), ...system});
  },
  async artifact(entry) {
    const into = `${CachesDirectoryPath}/qc-update-${entry.sha256}`;
    await copyFileAssets(`${DIR}/${entry.sha256}`, into);
    return into;
  },
};
