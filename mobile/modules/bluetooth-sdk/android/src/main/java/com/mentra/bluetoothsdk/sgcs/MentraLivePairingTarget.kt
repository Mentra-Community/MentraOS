package com.mentra.bluetoothsdk.sgcs

internal fun hasRequiredMentraLiveCoreCharacteristics(
        hasRxCharacteristic: Boolean,
        hasTxCharacteristic: Boolean,
): Boolean = hasRxCharacteristic && hasTxCharacteristic

internal fun isPendingMentraLivePairingTarget(
        connectedName: String,
        connectedAddress: String,
        pendingName: String,
        pendingAddress: String,
): Boolean {
    if (pendingAddress.isNotEmpty()) {
        return connectedAddress.equals(pendingAddress, ignoreCase = true)
    }
    return pendingName.isNotEmpty() && connectedName == pendingName
}

internal fun shouldRecoverConnectedMentraLivePairingTarget(
        isConnected: Boolean,
        connectedName: String,
        connectedAddress: String,
        pendingName: String,
        pendingAddress: String,
): Boolean =
        isConnected &&
                isPendingMentraLivePairingTarget(
                        connectedName,
                        connectedAddress,
                        pendingName,
                        pendingAddress,
                )
