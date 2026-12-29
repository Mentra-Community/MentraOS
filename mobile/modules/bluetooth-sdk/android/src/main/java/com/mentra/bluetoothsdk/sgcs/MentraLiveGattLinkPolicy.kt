package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothProfile

/** Decisions on Mentra Live's GATT link callbacks. */
internal object MentraLiveGattLinkPolicy {
    enum class GattStateEvent {
        /** The link this side is tearing down went down: finish the teardown. */
        COMPLETE_TEARDOWN,
        /** A late callback for a link being torn down: it must not change the connection state. */
        IGNORE_DURING_TEARDOWN,
        /** The link came up. */
        CONNECTED,
        /** The link went down cleanly. */
        DISCONNECTED,
        /** The link failed with a GATT error status. */
        ERROR,
        /** Connecting or disconnecting: nothing to do yet. */
        TRANSITIONAL,
    }

    /** What an `onConnectionStateChange(status, newState)` means for the link. */
    fun gattStateEvent(teardownPending: Boolean, status: Int, newState: Int): GattStateEvent {
        if (teardownPending) {
            return if (newState == BluetoothProfile.STATE_DISCONNECTED || status != BluetoothGatt.GATT_SUCCESS) {
                GattStateEvent.COMPLETE_TEARDOWN
            } else {
                GattStateEvent.IGNORE_DURING_TEARDOWN
            }
        }
        if (status != BluetoothGatt.GATT_SUCCESS) return GattStateEvent.ERROR
        return when (newState) {
            BluetoothProfile.STATE_CONNECTED -> GattStateEvent.CONNECTED
            BluetoothProfile.STATE_DISCONNECTED -> GattStateEvent.DISCONNECTED
            else -> GattStateEvent.TRANSITIONAL
        }
    }
}
