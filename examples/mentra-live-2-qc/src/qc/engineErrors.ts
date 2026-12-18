/** Engine's failure reasons, by key, in QC's own English: `t` shows them in the worker's language. */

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
  'ota:errorPhoneVerify': "The BES image packaged in QC doesn't match its checksum.",
  'ota:errorPhoneDownload': "The phone couldn't read the BES image packaged in QC.",
  'ota:errorPhoneSave': "The phone couldn't save the BES image.",
  'ota:errorPhoneStorage': 'The phone is out of space.',
  'ota:errorGeneric': 'The update failed.',
  'ota:errorGlassesUnknown': 'The update failed on the unit.',
};

/** Pairing failures: Engine reports them as message keys. */
export const PAIRING_ERRORS: Readonly<Record<string, string>> = {
  'errors:pairingCouldNotStart': "Pairing couldn't start. Press the button 3 times again and keep the unit close.",
  'errors:pairingBatteryTooLow': 'The unit battery is too low to pair. Charge it.',
};
