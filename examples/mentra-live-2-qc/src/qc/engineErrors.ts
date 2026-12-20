/** Engine's failure reasons, by key, in QC's own English: `t` shows them in the worker's language. */

import type {Model} from './model';

/**
 * Update failures by copy key, in QC's words, so that QC shows them in its own language. A key missing here
 * is shown as it is: still a precise reason, never Engine's English.
 */
export const UPDATE_ERRORS: Readonly<Record<string, string>> = {
  'ota:checkFailedMessage': "Couldn't check the unit's versions against the packaged update.",
  'ota:versionInfoFailedMessage': "Couldn't read the unit's versions. Keep it connected.",
  'ota:updateInfoUnavailableMessage': 'This build of QC has no packaged update.',
  'ota:errorBesNotStarted': "The unit couldn't start the BES update. Keep it close to the phone.",
  'ota:errorBesDidNotComeBack': "The unit didn't come back after the BES update. Turn it off and on.",
  'ota:errorBesRestartRequired': 'Turn the unit off and on to leave BES update mode.',
  'ota:errorFirmwareVerifyFailed': 'The unit rejected the BES image.',
  'ota:errorInstallFailed': "The unit couldn't install the update.",
  'ota:errorStalled': 'The update stopped making progress. Keep the unit close to the phone.',
  'ota:errorTimedOut': 'The update took too long.',
  'ota:errorRestartTimeout': "The unit didn't finish restarting. Turn it off and on.",
  'ota:errorPhoneVerify': "An image packaged in QC doesn't match its checksum.",
  'ota:errorPhoneDownload': "The phone couldn't read an image packaged in QC.",
  'ota:errorPhoneSave': "The phone couldn't save the update image.",
  'ota:errorPhoneStorage': 'The phone is out of space.',
  'ota:errorGeneric': 'The update failed.',
  'ota:errorGlassesUnknown': 'The update failed on the unit.',
};

/** Pairing failures, for each model: Engine reports them as message keys. Each model opens pairing its own way: a
 * Mentra Live 2 with a 5 s hold of its one button, a Mentra Live 1 with three presses of its power button. */
export const PAIRING_ERRORS: Readonly<Record<Model, Readonly<Record<string, string>>>> = {
  live_2: {
    'errors:pairingCouldNotStart': "Pairing couldn't start. Hold the button for 5 seconds again and keep the unit close.",
    'errors:pairingBatteryTooLow': 'The unit battery is too low to pair. Charge it.',
  },
  live: {
    'errors:pairingCouldNotStart': "Pairing couldn't start. Press the power button 3 times again and keep the unit close.",
    'errors:pairingBatteryTooLow': 'The unit battery is too low to pair. Charge it.',
  },
};
