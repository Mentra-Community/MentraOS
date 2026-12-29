package com.mentra.bluetoothsdk.sgcs

import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothProfile
import com.mentra.bluetoothsdk.sgcs.MentraLiveGattLinkPolicy.GattStateEvent
import org.junit.Assert.assertEquals
import org.junit.Test

class MentraLiveGattLinkPolicyTest {
    private val ok = BluetoothGatt.GATT_SUCCESS
    private val connected = BluetoothProfile.STATE_CONNECTED
    private val disconnected = BluetoothProfile.STATE_DISCONNECTED

    @Test
    fun duringTeardownOnlyALinkGoingDownCounts() {
        assertEquals(GattStateEvent.COMPLETE_TEARDOWN, event(true, ok, disconnected))
        assertEquals(GattStateEvent.COMPLETE_TEARDOWN, event(true, 8, connected))
        assertEquals(GattStateEvent.IGNORE_DURING_TEARDOWN, event(true, ok, connected))
    }

    @Test
    fun aSuccessfulCallbackFollowsTheNewState() {
        assertEquals(GattStateEvent.CONNECTED, event(false, ok, connected))
        assertEquals(GattStateEvent.DISCONNECTED, event(false, ok, disconnected))
        assertEquals(GattStateEvent.TRANSITIONAL, event(false, ok, BluetoothProfile.STATE_CONNECTING))
    }

    @Test
    fun anyErrorStatusIsAnErrorWhateverTheState() {
        assertEquals(GattStateEvent.ERROR, event(false, 133, connected))
        assertEquals(GattStateEvent.ERROR, event(false, 8, disconnected))
    }

    private fun event(teardown: Boolean, status: Int, state: Int) =
            MentraLiveGattLinkPolicy.gattStateEvent(teardown, status, state)
}
