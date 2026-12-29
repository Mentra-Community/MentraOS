import {engine} from '@mentra/engine';

import {packagedUpdate} from './packagedUpdate';

let started: Promise<void> | null = null;

/**
 * Starts Mentra Engine once, as the Mentra App does, so QC runs its services: pairing, update, gallery sync. QC is
 * offline and signed out: the update is the one packaged in its APK (packagedUpdate), the BES alone.
 */
export function startEngine(): Promise<void> {
  started ??= (async () => {
    engine.configure({auth: {}, config: {otaSource: packagedUpdate}});
    await engine.start();
    // Test photos and videos stay in the app: QC phones aren't for keeping them.
    await engine.gallery.setSaveToCameraRoll(false);
  })().catch(error => {
    started = null;
    throw error;
  });
  return started;
}
