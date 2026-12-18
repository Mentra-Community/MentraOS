import {copyFileAssets, CachesDirectoryPath, existsAssets, readFileAssets} from '@dr.pogodin/react-native-fs';
import type {OtaSource} from '@mentra/engine';

/**
 * QC's update, the BES `qc-update.json` pins, packaged in its APK by CI (.github/scripts/qc-update-bundle.mjs), so a unit updates with no network on
 * the phone or the glasses: `qc-update/manifest.json`, a Mentra Live 2 manifest that names the BES alone, and the BES
 * image as `qc-update/<sha256>`. Engine checks the image's sha256 against the manifest, as it does a download.
 */
const DIR = 'qc-update';

export const packagedUpdate: OtaSource = {
  async manifest(model) {
    if (model !== 'mentra_live_2') throw new Error(`QC has no update for ${model}`);
    const path = `${DIR}/manifest.json`;
    if (!(await existsAssets(path))) throw new Error('This build of QC has no packaged update');
    return readFileAssets(path, 'utf8');
  },
  async artifact(entry) {
    const into = `${CachesDirectoryPath}/qc-update-${entry.sha256}`;
    await copyFileAssets(`${DIR}/${entry.sha256}`, into);
    return into;
  },
};
