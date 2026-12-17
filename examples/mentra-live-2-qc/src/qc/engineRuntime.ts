import Constants from 'expo-constants';
import {engine} from '@mentra/engine';

import {packagedOtaPin} from './otaPin';

let started: Promise<void> | null = null;

/**
 * Starts Mentra Engine once, as the Mentra App does, so QC runs its services: pairing, update, gallery sync. QC is
 * offline and signed out. A CI build updates the unit to the OTA index it was packaged with (packagedOtaPin).
 */
export function startEngine(): Promise<void> {
  started ??= (async () => {
    const otaManifestUrl = packagedOtaPin(Constants.expoConfig?.extra);
    engine.configure({auth: {}, ...(otaManifestUrl !== undefined ? {config: {otaManifestUrl}} : {})});
    await engine.start();
    // Test photos and videos stay in the app: QC phones aren't for keeping them.
    await engine.gallery.setSaveToCameraRoll(false);
  })().catch(error => {
    started = null;
    throw error;
  });
  return started;
}
